//! Duplicate and merge commands.
//!
//! `merge_duplicate` remaps every reference to the absorbed source and
//! soft-deletes it in one transaction. `link_source_file` attaches a second PDF
//! to an existing source (same DOI, different bytes) after the same path, size,
//! extension, and hash checks the import command applies. `duplicate_status`
//! lets the library dialog explain a same-hash or same-DOI collision before the
//! user chooses.
//!
//! Payloads and results are mirrored by `mergeDuplicatePayloadSchema`,
//! `linkSourceFilePayloadSchema`, and `duplicateStatusPayloadSchema` in
//! `src/services/contracts.ts`; the typed client is `src/services/merge.ts`.

use std::io::ErrorKind;
use std::path::Path;

use serde::Serialize;
use serde_json::json;
use tauri::Manager;

use crate::commands::import::MAX_PDF_BYTES;
use crate::db::merge::{self, DuplicateCandidate, DuplicateStatus, LinkOutcome, MergeError};
use crate::db::sources::SourceMetadataRow;
use crate::db::{Db, DbError};
use crate::error::CommandError;
use crate::ingest::hash;
use crate::store::{paths, Store};

/// `merge_duplicate` result: the kept source row wrapped in `{ source }`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct MergeDuplicateResult {
    pub source: SourceMetadataRow,
}

/// `link_source_file` result. `linked` is false when the bytes were already
/// attached to this source, so the caller can say "already linked" instead of
/// reporting a second copy.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkSourceFileResult {
    pub source_id: String,
    pub linked: bool,
}

#[tauri::command]
pub fn merge_duplicate(
    app: tauri::AppHandle,
    db: tauri::State<'_, Db>,
    keep_id: String,
    absorb_id: String,
) -> Result<MergeDuplicateResult, CommandError> {
    let store = crate::commands::store::open_store(&app)?;
    let source = merge_duplicate_into(db.inner(), &store, &keep_id, &absorb_id)?;
    Ok(MergeDuplicateResult { source })
}

/// Copies every absorbed file under the keeper, then merges the rows.
///
/// Bytes go first: a crash or a failed merge leaves unused files under the
/// keeper, never a live row whose `rel_path` names a directory that purge will
/// delete. The planned moves decide the destination before anything is copied.
pub(crate) fn merge_duplicate_into(
    db: &Db,
    store: &Store,
    keep_id: &str,
    absorb_id: &str,
) -> Result<SourceMetadataRow, CommandError> {
    if keep_id.trim().is_empty() || absorb_id.trim().is_empty() {
        return Err(CommandError::validation("Two source ids are required.")
            .with_details(json!({ "field": "sourceId" })));
    }

    let moves = db
        .with_connection(|connection| Ok(merge::plan_file_moves(connection, keep_id, absorb_id)))
        .map_err(database_error)?
        .map_err(CommandError::from)?;

    // Refuse before copying anything when a row has lost its bytes.
    for planned in &moves {
        if !store.contains_file(&planned.from_rel_path)? {
            return Err(CommandError::not_found(format!(
                "A stored file for the absorbed paper is missing: {}.",
                planned.from_rel_path
            )));
        }
    }

    for planned in &moves {
        let (owner, relative) = paths::split_stored_path(&planned.to_rel_path)?;
        if owner != keep_id {
            return Err(CommandError::internal(
                "A planned merge path does not belong to the kept paper.",
            ));
        }
        let from = store.resolve_stored(&planned.from_rel_path)?;
        store.copy_from(keep_id, relative, &from)?;
    }

    let outcome = db
        .with_connection(|connection| {
            Ok(merge::merge_sources(
                connection, keep_id, absorb_id, &moves,
            ))
        })
        .map_err(database_error)?;
    outcome.map_err(CommandError::from)
}

#[tauri::command]
pub fn duplicate_status(
    db: tauri::State<'_, Db>,
    content_hash: Option<String>,
    doi: Option<String>,
) -> Result<DuplicateStatus, CommandError> {
    let content_hash = content_hash
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let doi = doi
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    if content_hash.is_none() && doi.is_none() {
        return Err(CommandError::validation(
            "A file hash or a DOI is required to check for duplicates.",
        )
        .with_details(json!({ "field": "contentHash" })));
    }

    let outcome = db
        .with_connection(|connection| {
            Ok(merge::duplicate_status(
                connection,
                &DuplicateCandidate {
                    content_hash,
                    doi,
                    cite_key: None,
                },
            ))
        })
        .map_err(database_error)?;

    outcome.map_err(CommandError::from)
}

#[tauri::command]
pub fn link_source_file(
    app: tauri::AppHandle,
    db: tauri::State<'_, Db>,
    source_id: String,
    path: String,
) -> Result<LinkSourceFileResult, CommandError> {
    let data_dir = app.path().app_data_dir().map_err(|error| {
        CommandError::internal(format!("Cannot resolve the app data directory: {error}"))
    })?;
    let store = Store::open(data_dir)?;
    link_source_file_into(db.inner(), &store, &source_id, Path::new(&path))
}

/// Validates, hashes, copies, and records a second PDF for one source.
pub(crate) fn link_source_file_into(
    db: &Db,
    store: &Store,
    source_id: &str,
    path: &Path,
) -> Result<LinkSourceFileResult, CommandError> {
    if source_id.trim().is_empty() {
        return Err(CommandError::validation("A source id is required.")
            .with_details(json!({ "field": "sourceId" })));
    }

    let declared_bytes = validate_source_path(path)?;
    let file_hash = hash::hash_file(path).map_err(|error| hash_error(path, error))?;
    if file_hash.bytes != declared_bytes {
        return Err(CommandError::io(
            "The PDF changed while it was being linked. Try again.",
        ));
    }

    // The unique `source_files.sha256` index owns these bytes. Re-linking the
    // same file to the same source is a no-op; another owner is a real clash.
    let existing = db
        .with_connection(|connection| {
            merge::find_source_file_by_hash(connection, &file_hash.sha256)
        })
        .map_err(database_error)?;
    if let Some((_, owner)) = existing {
        if owner == source_id {
            return Ok(LinkSourceFileResult {
                source_id: source_id.to_string(),
                linked: false,
            });
        }
        return Err(CommandError::validation(
            "These bytes already belong to another paper in the library.",
        )
        .with_details(json!({ "field": "path" })));
    }

    let short_hash: String = file_hash.sha256.chars().take(16).collect();
    let relative = format!("linked-{short_hash}.pdf");
    let (rel_path, stored) = store.copy_from_hashed(source_id, &relative, path)?;
    if stored.sha256 != file_hash.sha256 {
        // The file changed between the hash and the copy. The name embeds the
        // pre-hash and the row records the digest of the bytes written, so a
        // mismatch means neither describes the stored file: drop it and retry.
        let copied = paths::source_file(store.root(), source_id, &relative)?;
        let _ = std::fs::remove_file(copied);
        return Err(CommandError::io(
            "The PDF changed while it was being linked. Try again.",
        ));
    }

    let outcome = db
        .with_connection(|connection| {
            Ok(merge::link_second_file(
                connection,
                source_id,
                &rel_path,
                &stored.sha256,
                i64::try_from(stored.bytes).unwrap_or(i64::MAX),
            ))
        })
        .map_err(database_error)?;

    match outcome {
        Ok(LinkOutcome::Linked { .. }) => Ok(LinkSourceFileResult {
            source_id: source_id.to_string(),
            linked: true,
        }),
        Ok(LinkOutcome::AlreadyLinked { .. }) => Ok(LinkSourceFileResult {
            source_id: source_id.to_string(),
            linked: false,
        }),
        Err(error) => {
            // The row rolled back; drop the bytes this call just copied so the
            // source directory does not grow an unrecorded file.
            let copied = store.root().join(&rel_path);
            let _ = std::fs::remove_file(copied);
            Err(CommandError::from(error))
        }
    }
}

/// Mirrors `validate_source_path` in the import command: absolute path, a real
/// file, `.pdf`, and a size inside the 200 MB cap.
fn validate_source_path(path: &Path) -> Result<u64, CommandError> {
    if !path.is_absolute() {
        return Err(CommandError::validation(
            "Choose an absolute path to a PDF file.",
        ));
    }

    let metadata = match std::fs::metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == ErrorKind::NotFound => {
            return Err(CommandError::not_found(format!(
                "No file exists at {}.",
                path.display()
            )));
        }
        Err(error) => {
            return Err(CommandError::io(format!(
                "Cannot read {}: {error}",
                path.display()
            )));
        }
    };

    if !metadata.is_file() {
        return Err(CommandError::validation(format!(
            "{} is not a file.",
            path.display()
        )));
    }

    let is_pdf = path
        .extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("pdf"));
    if !is_pdf {
        return Err(CommandError::validation("Only PDF files can be linked."));
    }

    let bytes = metadata.len();
    if bytes == 0 {
        return Err(CommandError::validation("The PDF file is empty."));
    }
    if bytes > MAX_PDF_BYTES {
        return Err(CommandError::validation(
            "The PDF is larger than the 200 MB limit.",
        ));
    }

    Ok(bytes)
}

fn hash_error(path: &Path, error: std::io::Error) -> CommandError {
    match error.kind() {
        ErrorKind::NotFound => {
            CommandError::not_found(format!("No file exists at {}.", path.display()))
        }
        _ => CommandError::io(format!("Cannot read {}: {error}", path.display())),
    }
}

fn database_error(error: DbError) -> CommandError {
    CommandError::internal("The library database could not complete the request.")
        .with_details(json!({ "reason": error.to_string() }))
}

impl From<MergeError> for CommandError {
    fn from(error: MergeError) -> Self {
        match error {
            MergeError::Validation { field, message } => {
                CommandError::validation(message).with_details(json!({ "field": field }))
            }
            MergeError::NotFound(id) => CommandError::not_found(format!("No source with id {id}.")),
            MergeError::Db(source) => {
                CommandError::internal("The library database could not complete the merge.")
                    .with_details(json!({ "reason": source.to_string() }))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::maintenance::purge_into;
    use crate::commands::sources::read_source_pdf_into;
    use crate::error::ErrorCode;
    use crate::testing::TempDir;
    use std::fs;

    struct Env {
        temp: TempDir,
        db: Db,
        store: Store,
    }

    impl Env {
        fn new(prefix: &str) -> Self {
            let temp = TempDir::new(prefix);
            let db = Db::open(temp.join("researchspace.db")).expect("the database should open");
            let store = Store::open(temp.path()).expect("the store should open");
            Self { temp, db, store }
        }

        fn insert_source(&self, id: &str) {
            self.db
                .with_connection(|connection| {
                    connection.execute(
                        "INSERT INTO sources (id, csl_json, cite_key, title, content_hash)
                         VALUES (?1, ?2, ?3, ?4, ?5)",
                        rusqlite::params![
                            id,
                            format!(
                                "{{\"id\":\"{id}\",\"type\":\"document\",\"title\":\"Paper\"}}"
                            ),
                            format!("key-{id}"),
                            "Paper",
                            format!("hash-{id}")
                        ],
                    )?;
                    Ok(())
                })
                .expect("the source row should insert");
        }

        /// Writes `original.pdf` for one source and records its file row.
        fn insert_file(&self, file_id: &str, source_id: &str, bytes: &[u8]) {
            let rel_path = self
                .store
                .write(source_id, "original.pdf", bytes)
                .expect("the stored file should be written");
            self.db
                .with_connection(|connection| -> Result<(), DbError> {
                    connection.execute(
                        "INSERT INTO source_files (id, source_id, rel_path, sha256, bytes)
                         VALUES (?1, ?2, ?3, ?4, ?5)",
                        rusqlite::params![
                            file_id,
                            source_id,
                            rel_path,
                            crate::ingest::hash::hash_bytes(bytes),
                            i64::try_from(bytes.len()).expect("size fits"),
                        ],
                    )?;
                    Ok(())
                })
                .expect("the file row should insert");
        }

        fn file_count(&self) -> i64 {
            self.db
                .with_connection(|connection| {
                    Ok(connection
                        .query_row("SELECT COUNT(*) FROM source_files", [], |row| row.get(0))?)
                })
                .expect("the count should be readable")
        }

        fn file_paths(&self, source_id: &str) -> Vec<String> {
            self.db
                .with_connection(|connection| {
                    let mut statement = connection.prepare(
                        "SELECT rel_path FROM source_files
                          WHERE source_id = ?1
                          ORDER BY rel_path",
                    )?;
                    let rows = statement
                        .query_map([source_id], |row| row.get::<_, String>(0))?
                        .collect::<Result<Vec<_>, _>>()?;
                    Ok(rows)
                })
                .expect("the file rows should be readable")
        }
    }

    fn write_test_file(directory: &Path, name: &str, bytes: &[u8]) -> std::path::PathBuf {
        let path = directory.join(name);
        fs::write(&path, bytes).expect("the test file should be writable");
        path
    }

    #[test]
    fn links_a_second_pdf_and_reports_a_repeat_as_already_linked() {
        let env = Env::new("merge-command-link");
        env.insert_source("src-1");
        env.db
            .with_connection(|connection| {
                connection.execute(
                    "INSERT INTO source_files (id, source_id, rel_path, sha256, bytes)
                     VALUES ('file-1', 'src-1', 'sources/src-1/original.pdf', 'hash-src-1', 4)",
                    [],
                )?;
                Ok(())
            })
            .expect("the original file row should insert");

        let path = write_test_file(env.temp.path(), "second.pdf", b"%PDF-1.4 second");
        let first = link_source_file_into(&env.db, &env.store, "src-1", &path)
            .expect("the first link should succeed");
        assert!(first.linked);
        assert_eq!(first.source_id, "src-1");
        assert_eq!(env.file_count(), 2);

        let repeat = link_source_file_into(&env.db, &env.store, "src-1", &path)
            .expect("re-linking the same bytes should succeed");
        assert!(!repeat.linked, "the repeat must be a no-op");
        assert_eq!(env.file_count(), 2);
    }

    #[test]
    fn rejects_a_non_pdf_and_a_missing_file() {
        let env = Env::new("merge-command-invalid");
        env.insert_source("src-1");

        let text = write_test_file(env.temp.path(), "notes.txt", b"not a pdf");
        let extension = link_source_file_into(&env.db, &env.store, "src-1", &text)
            .expect_err("a text file must be rejected");
        assert_eq!(extension.code, ErrorCode::Validation);

        let missing =
            link_source_file_into(&env.db, &env.store, "src-1", &env.temp.join("missing.pdf"))
                .expect_err("a missing file must be rejected");
        assert_eq!(missing.code, ErrorCode::NotFound);
        assert_eq!(env.file_count(), 0);
    }

    #[test]
    fn a_merged_pdf_moves_under_the_keeper_and_survives_the_purge() {
        let env = Env::new("merge-command-files");
        env.insert_source("src-keep");
        env.insert_source("src-absorb");
        let keep_bytes: &[u8] = b"%PDF-1.4 first bytes";
        let absorb_bytes: &[u8] = b"%PDF-1.4 second bytes";
        env.insert_file("file-keep", "src-keep", keep_bytes);
        env.insert_file("file-absorb", "src-absorb", absorb_bytes);

        merge_duplicate_into(&env.db, &env.store, "src-keep", "src-absorb")
            .expect("the merge should succeed");

        // Both files now live under the keeper, and their bytes are there.
        let keeper_files = env.file_paths("src-keep");
        assert_eq!(keeper_files.len(), 2, "original plus the absorbed file");
        for rel_path in &keeper_files {
            assert!(
                rel_path.starts_with("sources/src-keep/"),
                "a merged file kept the absorbed path: {rel_path}"
            );
            assert!(
                env.temp.path().join(rel_path).is_file(),
                "the merged file is missing on disk: {rel_path}"
            );
        }

        // Purge deletes the absorbed directory; the keeper's files must survive.
        let purged = purge_into(&env.db, &env.store).expect("the purge should run");
        assert_eq!(purged.purged, 1, "only the absorbed source is purged");
        for rel_path in &keeper_files {
            assert!(
                env.temp.path().join(rel_path).is_file(),
                "purge deleted a file a live row still names: {rel_path}"
            );
        }

        // The reader resolves the keeper's PDF after the merge and the purge.
        let read = read_source_pdf_into(&env.db, &env.store, "src-keep")
            .expect("the kept PDF should stay readable");
        assert_eq!(read.sha256, crate::ingest::hash::hash_bytes(keep_bytes));
        assert_eq!(
            read.bytes,
            i64::try_from(keep_bytes.len()).expect("size fits")
        );
    }

    #[test]
    fn maps_merge_failures_to_the_command_contract() {
        let validation = CommandError::from(MergeError::Validation {
            field: "path".to_string(),
            message: "These bytes already belong to another paper.".to_string(),
        });
        assert_eq!(validation.code, ErrorCode::Validation);
        assert_eq!(
            validation.details,
            Some(json!({ "field": "path" })),
            "the failing field must reach the renderer"
        );

        let missing = CommandError::from(MergeError::NotFound("src-1".to_string()));
        assert_eq!(missing.code, ErrorCode::NotFound);
        assert_eq!(missing.message, "No source with id src-1.");
    }
}
