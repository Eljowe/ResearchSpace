//! Purge of soft-deleted papers (Settings -> Storage).
//!
//! `source_delete` is soft: the `sources` row keeps `deleted_at` and its
//! `sources/<id>/` tree stays on disk (`src-tauri/src/commands/sources.rs`).
//! These two commands make the removal explicit and user-initiated:
//! `maintenance_deleted_summary` reports what a purge would remove, and
//! `maintenance_purge` deletes each deleted source's directory and row, then
//! reports what went and which ids failed.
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
use tauri::{Manager, State};

use crate::db::maintenance::{delete_source_row, list_deleted_source_ids};
use crate::db::{Db, DbError};
use crate::error::CommandError;
use crate::store::Store;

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
pub fn maintenance_deleted_summary(
    app: tauri::AppHandle,
    db: State<'_, Db>,
) -> Result<DeletedSummary, CommandError> {
    let store = open_store(&app)?;
    summary_into(db.inner(), &store)
}

/// Removes every soft-deleted source's files and row, one id at a time.
#[tauri::command]
pub fn maintenance_purge(
    app: tauri::AppHandle,
    db: State<'_, Db>,
) -> Result<PurgeResult, CommandError> {
    let store = open_store(&app)?;
    purge_into(db.inner(), &store)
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

/// Deletes each soft-deleted source's directory and row.
///
/// The directory goes first and the row second: a failure in either step keeps
/// the row, so the next purge sees it again and finishes the job. A row that
/// vanished between the list and the delete counts as done (nothing left to
/// remove), which makes a second sweep a no-op.
pub(crate) fn purge_into(db: &Db, store: &Store) -> Result<PurgeResult, CommandError> {
    let ids = db
        .with_connection(list_deleted_source_ids)
        .map_err(database_error)?;

    let mut purged = 0usize;
    let mut bytes_freed = 0u64;
    let mut failed = Vec::new();

    for id in ids {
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

        if let Err(error) = store.delete_source(&id) {
            failed.push(PurgeFailure {
                source_id: id,
                message: error.to_string(),
            });
            continue;
        }

        match db.with_connection(|connection| delete_source_row(connection, &id)) {
            Ok(true) => {
                purged += 1;
                bytes_freed += measured;
            }
            // Another writer removed the row first; the files are gone and there
            // is nothing left to count.
            Ok(false) => {}
            Err(error) => failed.push(PurgeFailure {
                source_id: id,
                message: error.to_string(),
            }),
        }
    }

    // Ids and counts only: no paper text, titles, or file names.
    if purged > 0 || !failed.is_empty() {
        let failed_ids: Vec<&str> = failed
            .iter()
            .map(|failure| failure.source_id.as_str())
            .collect();
        eprintln!(
            "maintenance_purge: purged {purged} source(s), {bytes_freed} bytes freed, {} failed {:?}",
            failed.len(),
            failed_ids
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
}
