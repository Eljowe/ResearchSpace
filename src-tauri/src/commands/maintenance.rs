//! Purge of soft-deleted papers (Settings -> Storage).
//!
//! `source_delete` is soft: the `sources` row keeps `deleted_at` and its
//! `sources/<id>/` tree stays on disk (`src-tauri/src/commands/sources.rs`).
//! These two commands make the removal explicit and user-initiated:
//! `maintenance_deleted_summary` reports what a purge would remove, and
//! `maintenance_purge` deletes each deleted source's row and then its
//! directory, and reports what went and which ids failed.
//!
//! Purging is a command, not a `maintenance.purge` job, because v1 has no job
//! runner (ADR-014); the planned queue is only the target design
//! (`docs/ARCHITECTURE.md` section 9). Failures are per id and never abort the
//! sweep, so a retry finishes what is left.
//!
//! The results are mirrored by `maintenanceDeletedSummarySchema`,
//! `purgeFailureSchema` and `maintenancePurgeResultSchema` in
//! `src/services/contracts.ts`.

use serde::Serialize;
use serde_json::json;
use tauri::Manager;

use crate::db::maintenance::{delete_source_row, list_deleted_source_ids, live_file_refs};
use crate::db::{Db, DbError};
use crate::error::CommandError;
use crate::logging;
use crate::store::{paths, Store, SOURCES_DIR};

/// `maintenance_deleted_summary` result; mirrors
/// `maintenanceDeletedSummarySchema` in `src/services/contracts.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeletedSummary {
    pub sources: usize,
    pub bytes: u64,
}

/// One id a purge could not finish; mirrors `purgeFailureSchema`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PurgeFailure {
    pub source_id: String,
    pub message: String,
}

/// `maintenance_purge` result; mirrors `maintenancePurgeResultSchema`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PurgeResult {
    pub purged: usize,
    pub bytes_freed: u64,
    #[serde(default)]
    pub failed: Vec<PurgeFailure>,
}

fn database_error(error: DbError) -> CommandError {
    CommandError::internal("The library database could not complete the request.")
        .with_details(json!({ "reason": error.to_string() }))
}

/// Sums the files of every soft-deleted source.
#[tauri::command]
pub async fn maintenance_deleted_summary(
    app: tauri::AppHandle,
) -> Result<DeletedSummary, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let store = open_store(&app)?;
        summary_into(app.state::<Db>().inner(), &store)
    })
    .await
    .map_err(|error| CommandError::internal(format!("The maintenance task failed: {error}")))?
}

/// Removes every soft-deleted source's files and row, one id at a time.
#[tauri::command]
pub async fn maintenance_purge(app: tauri::AppHandle) -> Result<PurgeResult, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let store = open_store(&app)?;
        purge_into(app.state::<Db>().inner(), &store)
    })
    .await
    .map_err(|error| CommandError::internal(format!("The purge task failed: {error}")))?
}

fn open_store(app: &tauri::AppHandle) -> Result<Store, CommandError> {
    let data_dir = app.path().app_data_dir().map_err(|error| {
        CommandError::internal(format!("Cannot resolve the app data directory: {error}"))
    })?;
    Store::open(data_dir).map_err(store_error)
}

/// A filesystem failure reaches the user as one plain sentence; the
/// operating-system text stays in developer details.
fn store_error(error: crate::store::StoreError) -> CommandError {
    CommandError::internal("The stored paper files could not be read or removed.")
        .with_details(json!({ "reason": error.to_string() }))
}

/// Files a merge left under another source; repaired at startup and before a
/// purge.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RepairReport {
    pub repaired: usize,
    pub missing: usize,
}

/// Copies each mislaid file under its owner and rewrites the row.
///
/// A library merged before the keeper rewrite stores a survivor's `rel_path` as
/// `sources/<absorbed>/...`; purge would delete those bytes. The copy happens
/// first, so an interrupted repair leaves unused bytes, never a row pointing at
/// nothing. A row whose old file is already gone is counted as `missing`.
pub(crate) fn repair_merged_file_paths(
    db: &Db,
    store: &Store,
) -> Result<RepairReport, CommandError> {
    let rows = db
        .with_connection(crate::db::merge::mismatched_file_paths)
        .map_err(database_error)?;

    let mut report = RepairReport::default();
    for row in rows {
        let present = store
            .resolve_stored(&row.rel_path)
            .map(|path| path.is_file())
            .unwrap_or(false);
        if !present {
            report.missing += 1;
            continue;
        }

        let Ok((_, relative)) = paths::split_stored_path(&row.rel_path) else {
            report.missing += 1;
            continue;
        };
        let short: String = row.sha256.chars().take(16).collect();
        let base = relative
            .rsplit_once('/')
            .map(|(_, name)| name.to_string())
            .unwrap_or_else(|| relative.to_string());

        let mut attempt = 0usize;
        let destination = loop {
            let candidate = match attempt {
                0 => relative.to_string(),
                1 => format!("merged-{short}-{base}"),
                _ => format!("merged-{short}-{attempt}-{base}"),
            };
            let rel_path = format!("{SOURCES_DIR}/{}/{candidate}", row.source_id);
            let row_taken = db
                .with_connection(|connection| {
                    crate::db::merge::file_path_taken(connection, &row.source_id, &rel_path)
                })
                .map_err(database_error)?;
            let disk_taken = store.contains_file(&rel_path)?;
            if !row_taken && !disk_taken {
                break rel_path;
            }
            attempt += 1;
        };

        let from = store.resolve_stored(&row.rel_path)?;
        let (owner, destination_relative) = paths::split_stored_path(&destination)?;
        store.copy_from(owner, destination_relative, &from)?;
        db.with_connection(|connection| {
            crate::db::merge::set_file_rel_path(connection, &row.id, &destination)
        })
        .map_err(database_error)?;
        report.repaired += 1;
    }

    Ok(report)
}

pub(crate) fn summary_into(db: &Db, store: &Store) -> Result<DeletedSummary, CommandError> {
    let ids = db
        .with_connection(list_deleted_source_ids)
        .map_err(database_error)?;

    let mut bytes = 0u64;
    for id in &ids {
        bytes += store.source_bytes(id).map_err(store_error)?;
    }

    Ok(DeletedSummary {
        sources: ids.len(),
        bytes,
    })
}

/// Deletes each soft-deleted source's row and then its directory.
///
/// The row goes first: a failure there leaves the files for a later purge, and
/// the id is still listed. Once the row is gone the files cannot be found by a
/// retry, so a failed directory delete is reported as a leftover instead of
/// silently dropping the bytes. A row that vanished between the list and the
/// delete counts as done (nothing left to remove), which makes a second sweep a
/// no-op.
pub(crate) fn purge_into(db: &Db, store: &Store) -> Result<PurgeResult, CommandError> {
    let ids = db
        .with_connection(list_deleted_source_ids)
        .map_err(database_error)?;

    let mut purged = 0usize;
    let mut bytes_freed = 0u64;
    let mut failed = Vec::new();

    for id in ids {
        // A live row that still names a file in this folder must not lose it.
        let prefix = format!("{SOURCES_DIR}/{id}/");
        let referenced = db
            .with_connection(|connection| live_file_refs(connection, &prefix))
            .map_err(database_error)?;
        let still_used = referenced
            .iter()
            .any(|rel_path| !matches!(store.contains_file(rel_path), Ok(false)));
        if still_used {
            failed.push(PurgeFailure {
                source_id: id,
                message:
                    "A live paper still uses a file in this paper's folder; nothing was deleted."
                        .to_string(),
            });
            continue;
        }

        let measured = match store.source_bytes(&id) {
            Ok(bytes) => bytes,
            Err(error) => {
                failed.push(PurgeFailure {
                    source_id: id,
                    message: error.to_string(),
                });
                continue;
            }
        };

        match db.with_connection(|connection| delete_source_row(connection, &id)) {
            Ok(true) => {}
            // Another writer removed the row first; there is nothing left to
            // count.
            Ok(false) => continue,
            Err(error) => {
                failed.push(PurgeFailure {
                    source_id: id,
                    message: error.to_string(),
                });
                continue;
            }
        }

        match store.delete_source(&id) {
            Ok(()) => {
                purged += 1;
                bytes_freed += measured;
            }
            // The row is gone, so a retry will not find these bytes. Report the
            // leftover rather than leave it unexplained.
            Err(error) => failed.push(PurgeFailure {
                source_id: id,
                message: format!(
                    "The paper's row was removed, but stored files could not be deleted: {error}"
                ),
            }),
        }
    }

    // Ids and counts only: no paper text, titles, or file names.
    if purged > 0 || !failed.is_empty() {
        let failed_ids: Vec<&str> = failed
            .iter()
            .map(|failure| failure.source_id.as_str())
            .collect();
        logging::info(
            "maintenance",
            &format!(
                "purge: {purged} purged, {bytes_freed} bytes freed, {} failed {:?}",
                failed.len(),
                failed_ids
            ),
        );
    }

    Ok(PurgeResult {
        purged,
        bytes_freed,
        failed,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::DB_FILE_NAME;
    use crate::testing::TempDir;

    struct PurgeEnv {
        _temp: TempDir,
        db: Db,
        store: Store,
    }

    impl PurgeEnv {
        fn new(prefix: &str) -> Self {
            let temp = TempDir::new(prefix);
            let db = Db::open(temp.join(DB_FILE_NAME)).expect("the database should open");
            let store = Store::open(temp.path()).expect("the store should open");
            Self {
                _temp: temp,
                db,
                store,
            }
        }

        /// Inserts one source row, writes `original.pdf`, and soft-deletes it
        /// when `deleted` is true.
        fn seed(&self, id: &str, bytes: &[u8], deleted: bool) {
            self.db
                .with_connection(|connection| -> Result<(), DbError> {
                    connection.execute(
                        "INSERT INTO sources (id, csl_json, cite_key, title)
                         VALUES (?1, ?2, ?3, 'A paper')",
                        rusqlite::params![id, format!(r#"{{"id":"{id}"}}"#), format!("key-{id}")],
                    )?;
                    if deleted {
                        connection.execute(
                            "UPDATE sources
                                SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
                              WHERE id = ?1",
                            rusqlite::params![id],
                        )?;
                    }
                    Ok(())
                })
                .expect("the source row should insert");
            self.store
                .write(id, "original.pdf", bytes)
                .expect("the stored file should be written");
        }

        fn source_count(&self, id: &str) -> i64 {
            self.db
                .with_connection(|connection| {
                    Ok(connection.query_row(
                        "SELECT COUNT(*) FROM sources WHERE id = ?1",
                        rusqlite::params![id],
                        |row| row.get(0),
                    )?)
                })
                .expect("the count should run")
        }

        /// Inserts one `source_files` row pointing at an arbitrary stored path.
        fn insert_file_row(&self, file_id: &str, source_id: &str, rel_path: &str, sha: &str) {
            self.db
                .with_connection(|connection| -> Result<(), DbError> {
                    connection.execute(
                        "INSERT INTO source_files (id, source_id, rel_path, sha256, bytes)
                         VALUES (?1, ?2, ?3, ?4, 8)",
                        rusqlite::params![file_id, source_id, rel_path, sha],
                    )?;
                    Ok(())
                })
                .expect("the file row should insert");
        }

        fn file_exists(&self, rel_path: &str) -> bool {
            self.store
                .resolve_stored(rel_path)
                .map(|path| path.is_file())
                .expect("the stored path should resolve")
        }

        fn rel_path_of(&self, file_id: &str) -> String {
            self.db
                .with_connection(|connection| {
                    Ok(connection.query_row(
                        "SELECT rel_path FROM source_files WHERE id = ?1",
                        rusqlite::params![file_id],
                        |row| row.get::<_, String>(0),
                    )?)
                })
                .expect("the file row should be readable")
        }
    }

    #[test]
    fn summary_counts_the_deleted_sources_and_their_files() {
        let env = PurgeEnv::new("maintenance-summary");
        env.seed("src-deleted", b"%PDF-1.7 ten", true);
        env.seed("src-live", b"%PDF-1.7 keep", false);

        let summary = summary_into(&env.db, &env.store).expect("the summary should run");

        assert_eq!(summary.sources, 1, "only the soft-deleted source counts");
        assert_eq!(summary.bytes, 12, "the deleted source's file is measured");
    }

    #[test]
    fn purge_removes_rows_and_directories_and_is_idempotent() {
        let env = PurgeEnv::new("maintenance-purge");
        env.seed("src-deleted", b"%PDF-1.7 gone", true);
        env.seed("src-live", b"%PDF-1.7 keep", false);

        let result = purge_into(&env.db, &env.store).expect("the purge should run");

        assert_eq!(result.purged, 1);
        assert_eq!(result.bytes_freed, 13);
        assert!(result.failed.is_empty(), "nothing should fail: {result:?}");
        assert_eq!(env.source_count("src-deleted"), 0, "the row is gone");
        assert_eq!(
            env.store
                .source_bytes("src-deleted")
                .expect("the size should be readable"),
            0,
            "the directory is gone"
        );

        assert_eq!(
            env.source_count("src-live"),
            1,
            "a live source is untouched"
        );
        assert_eq!(
            env.store
                .source_bytes("src-live")
                .expect("the size should be readable"),
            13,
            "a live source keeps its files"
        );

        let again = purge_into(&env.db, &env.store).expect("the second purge should run");
        assert_eq!(again.purged, 0);
        assert_eq!(again.bytes_freed, 0);
        assert!(again.failed.is_empty());
        assert_eq!(env.source_count("src-live"), 1, "still untouched");
    }

    #[test]
    fn purge_leaves_the_staging_directory_alone() {
        let env = PurgeEnv::new("maintenance-purge-tmp");
        env.seed("src-deleted", b"%PDF-1.7 gone", true);

        let staged = env
            .store
            .root()
            .join(crate::store::TEMP_DIR)
            .join("download.pdf");
        std::fs::create_dir_all(staged.parent().expect("the staging file has a parent"))
            .expect("tmp/ should exist");
        std::fs::write(&staged, b"%PDF-1.7 staged").expect("the staged file should exist");

        let result = purge_into(&env.db, &env.store).expect("the purge should run");

        assert_eq!(result.purged, 1);
        assert_eq!(
            result.bytes_freed, 13,
            "only the source's own bytes are counted"
        );
        assert!(
            staged.is_file(),
            "a staging file is not library content and must survive a purge"
        );
    }

    #[test]
    fn purge_refuses_a_folder_a_live_row_still_names() {
        let env = PurgeEnv::new("maintenance-purge-refused");
        env.seed("src-gone", b"%PDF-1.7 survivor", true);
        env.seed("src-live", b"%PDF-1.7 keeper", false);
        // The pre-fix merge state: a live row still names the deleted folder.
        env.insert_file_row(
            "file-moved",
            "src-live",
            "sources/src-gone/original.pdf",
            "hash-moved",
        );

        let result = purge_into(&env.db, &env.store).expect("the purge should run");

        assert_eq!(result.purged, 0, "the referenced folder must be kept");
        assert_eq!(
            result.failed.len(),
            1,
            "the refusal is reported: {result:?}"
        );
        assert_eq!(result.failed[0].source_id, "src-gone");
        assert!(
            env.file_exists("sources/src-gone/original.pdf"),
            "a live row's file must not be deleted"
        );
        assert_eq!(
            env.source_count("src-gone"),
            1,
            "the row stays for a later purge"
        );
    }

    #[test]
    fn purge_keeps_files_when_the_row_cannot_be_deleted() {
        let env = PurgeEnv::new("maintenance-purge-row-fails");
        env.seed("src-deleted", b"%PDF-1.7 kept", true);
        env.db
            .with_connection(|connection| {
                connection.execute_batch(
                    "CREATE TRIGGER refuse_source_delete BEFORE DELETE ON sources
                     BEGIN SELECT RAISE(ABORT, 'refused'); END;",
                )?;
                Ok(())
            })
            .expect("the trigger should install");

        let result = purge_into(&env.db, &env.store).expect("the purge should report the failure");

        assert_eq!(result.purged, 0, "the row could not be deleted");
        assert_eq!(
            result.failed.len(),
            1,
            "the failure is reported: {result:?}"
        );
        assert_eq!(env.source_count("src-deleted"), 1, "the row stays");
        assert!(
            env.file_exists("sources/src-deleted/original.pdf"),
            "a row that survived must keep its files"
        );
    }

    #[test]
    fn repair_moves_a_merged_file_back_under_its_owner() {
        let env = PurgeEnv::new("maintenance-repair");
        env.seed("src-gone", b"%PDF-1.7 survivor", true);
        env.seed("src-live", b"%PDF-1.7 keeper", false);
        env.insert_file_row(
            "file-moved",
            "src-live",
            "sources/src-gone/original.pdf",
            "hash-moved",
        );

        let report = repair_merged_file_paths(&env.db, &env.store).expect("the repair should run");

        assert_eq!(report.repaired, 1);
        assert_eq!(report.missing, 0);
        let repaired = env.rel_path_of("file-moved");
        assert!(
            repaired.starts_with("sources/src-live/"),
            "the row still names the absorbed folder: {repaired}"
        );
        assert!(
            env.file_exists(&repaired),
            "the bytes moved under the owner: {repaired}"
        );

        // A second pass is a no-op, and the purge can now finish.
        let again = repair_merged_file_paths(&env.db, &env.store).expect("the rerun should work");
        assert_eq!(again.repaired, 0);

        let purged = purge_into(&env.db, &env.store).expect("the purge should run");
        assert_eq!(purged.purged, 1);
        assert!(
            env.file_exists(&repaired),
            "the repaired file survives the absorbed folder's purge"
        );
    }
}
