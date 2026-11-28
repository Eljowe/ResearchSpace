//! Import one PDF: validate, hash, duplicate-check, copy, and record rows.
//!
//! The pipeline follows `docs/ARCHITECTURE.md` section 5 steps 1-5. The command
//! is a thin adapter; [`import_pdf_into`] holds the work so tests can drive it
//! with a temp database and store instead of a Tauri `AppHandle`.
//!
//! The result serialises as `{ status: "imported" | "duplicate", sourceId,
//! warning? }` and is mirrored by `importResultSchema` in
//! `src/services/contracts.ts`. `warning` is present only when the import
//! succeeded but the file deserves a caveat in the queue; today that is an
//! encrypted PDF, detected without parsing by
//! [`crate::ingest::diagnostics::looks_encrypted_file`].

use std::io::ErrorKind;
use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use serde::Serialize;
use tauri::Manager;
use uuid::Uuid;

use crate::db::sources::{self, ImportedSource};
use crate::db::{Db, DbError};
use crate::error::CommandError;
use crate::ingest::diagnostics;
use crate::ingest::hash;
use crate::store::{Store, ORIGINAL_FILE};

/// Largest accepted PDF, matching the 200 MB cap in ARCHITECTURE section 5.
pub const MAX_PDF_BYTES: u64 = 200 * 1024 * 1024;

/// A non-fatal caveat attached to an imported source.
///
/// Serialises as the lowercase string (`"encrypted"`); the renderer maps it to
/// the queue's warning chip. A real OCR-less text layer is detected later, from
/// the renderer's extraction result (`E_PDF_NO_TEXT`), not here.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ImportWarning {
    /// The file carries a `/Encrypt` marker; pdf.js may need a password.
    Encrypted,
}

/// What an import did, as seen by the renderer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum ImportResult {
    /// A new source and its stored file were created.
    Imported {
        #[serde(rename = "sourceId")]
        source_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        warning: Option<ImportWarning>,
    },
    /// The bytes already belong to a source; nothing was copied or inserted.
    Duplicate {
        #[serde(rename = "sourceId")]
        source_id: String,
    },
}

#[tauri::command]
pub async fn import_pdf(app: tauri::AppHandle, path: String) -> Result<ImportResult, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let data_dir = app.path().app_data_dir().map_err(|error| {
            CommandError::internal(format!("Cannot resolve the app data directory: {error}"))
        })?;
        let store = Store::open(data_dir)?;
        let database = app.state::<Db>();
        // One import at a time across the process: two files imported at once
        // would race the duplicate check and the store copy for the same bytes.
        let _guard = lock_imports();
        import_pdf_into(database.inner(), &store, Path::new(&path))
    })
    .await
    .map_err(|error| CommandError::internal(format!("The import task failed: {error}")))?
}

/// Serialises the write half of every import (local file or URL).
///
/// The duplicate check and the store copy are two steps that assume no other
/// import inserts the same bytes between them. The guard is held only around
/// the work that touches the database and the store, never across a download.
static IMPORT_LOCK: Mutex<()> = Mutex::new(());

/// Blocks until any running import finishes. A poisoned lock is recovered: the
/// next import still needs to run, and the database itself rejects bad state.
pub(crate) fn lock_imports() -> MutexGuard<'static, ()> {
    IMPORT_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Validates, hashes, deduplicates, copies, and records one PDF.
pub(crate) fn import_pdf_into(
    db: &Db,
    store: &Store,
    path: &Path,
) -> Result<ImportResult, CommandError> {
    let declared_bytes = validate_source_path(path)?;

    // The one parsing-free PDF check worth doing before any bytes are copied:
    // an encrypted file imports fine but cannot be read by pdf.js without a
    // password. A scan failure falls through to the hash, which reports it.
    let warning = match diagnostics::looks_encrypted_file(path) {
        Ok(true) => Some(ImportWarning::Encrypted),
        Ok(false) => None,
        Err(_) => None,
    };

    // The pre-copy hash only gates the duplicate lookup, so a duplicate costs
    // no copy. The digest that gets recorded is the one the copy returns.
    let file_hash = hash::hash_file(path).map_err(|error| hash_error(path, error))?;
    if file_hash.bytes != declared_bytes {
        return Err(CommandError::io(
            "The PDF changed while it was being imported. Try again.",
        ));
    }

    let existing = db
        .with_connection(|connection| {
            sources::find_source_id_by_content_hash(connection, &file_hash.sha256)
        })
        .map_err(db_error)?;
    if let Some(source_id) = existing {
        return Ok(ImportResult::Duplicate { source_id });
    }

    let source_id = Uuid::now_v7().to_string();
    let file_id = Uuid::now_v7().to_string();
    let title = title_from_path(path);
    let csl_json = serde_json::json!({
        "id": &source_id,
        "type": "document",
        "title": &title,
    })
    .to_string();
    let cite_key = default_cite_key(&source_id);

    let (rel_path, stored) = store.copy_from_hashed(&source_id, ORIGINAL_FILE, path)?;
    if stored.sha256 != file_hash.sha256 {
        // The source changed between the duplicate check and the copy. Neither
        // digest describes both bytes, so drop the copy and ask for a retry;
        // the next attempt re-runs the duplicate check against the new bytes.
        let _ = store.delete_source(&source_id);
        return Err(CommandError::io(
            "The PDF changed while it was being imported. Try again.",
        ));
    }

    let record = ImportedSource {
        id: &source_id,
        file_id: &file_id,
        title: &title,
        csl_json: &csl_json,
        cite_key: &cite_key,
        content_hash: &stored.sha256,
        rel_path: &rel_path,
        bytes: i64::try_from(stored.bytes)
            .map_err(|_| CommandError::validation("The PDF is too large to import."))?,
    };

    if let Err(error) =
        db.with_connection(|connection| sources::insert_imported_source(connection, &record))
    {
        // The rows rolled back with the transaction; remove the copied bytes.
        let _ = store.delete_source(&source_id);
        return Err(db_error(error));
    }

    Ok(ImportResult::Imported { source_id, warning })
}

/// Checks path shape, existence, extension, and size before any bytes move.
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
        return Err(CommandError::validation("Only PDF files can be imported."));
    }

    let bytes = metadata.len();
    if bytes == 0 {
        return Err(CommandError::validation("The PDF file is empty."));
    }
    if bytes > MAX_PDF_BYTES {
        return Err(CommandError::validation(
            "The PDF is larger than the 200 MB import limit.",
        ));
    }

    Ok(bytes)
}

/// Title shown until metadata arrives: the file name without `.pdf`.
fn title_from_path(path: &Path) -> String {
    path.file_stem()
        .map(|stem| stem.to_string_lossy().trim().to_string())
        .filter(|stem| !stem.is_empty())
        .unwrap_or_else(|| "Untitled".to_string())
}

/// Placeholder cite key, unique by construction; M1-02 replaces it.
fn default_cite_key(source_id: &str) -> String {
    let short: String = source_id.chars().take(8).collect();
    format!("import-{short}")
}

fn hash_error(path: &Path, error: std::io::Error) -> CommandError {
    match error.kind() {
        ErrorKind::NotFound => {
            CommandError::not_found(format!("No file exists at {}.", path.display()))
        }
        _ => CommandError::io(format!("Cannot read {}: {error}", path.display())),
    }
}

fn db_error(error: DbError) -> CommandError {
    CommandError::internal("The library database could not record the import.")
        .with_details(serde_json::json!({ "reason": error.to_string() }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::ErrorCode;
    use crate::ingest::hash::hash_bytes;
    use crate::testing::TempDir;
    use std::fs;
    use std::path::PathBuf;

    /// The gate fixture, or a generated minimal PDF when the fetch script has
    /// not run on this machine (PDFs are gitignored).
    fn fixture_pdf(directory: &Path) -> PathBuf {
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("tests")
            .join("fixtures")
            .join("pdfs")
            .join("E10.pdf");
        if fixture.is_file() {
            return fixture;
        }

        const MINIMAL_PDF: &[u8] = b"%PDF-1.4\n\
1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n\
2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n\
3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n\
trailer\n<< /Size 4 /Root 1 0 R >>\n%%EOF\n";

        let generated = directory.join("E10.pdf");
        fs::write(&generated, MINIMAL_PDF).expect("the generated fixture should be writable");
        generated
    }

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

        fn counts(&self) -> (i64, i64) {
            self.db
                .with_connection(|connection| {
                    let sources: i64 =
                        connection
                            .query_row("SELECT COUNT(*) FROM sources", [], |row| row.get(0))?;
                    let files: i64 =
                        connection
                            .query_row("SELECT COUNT(*) FROM source_files", [], |row| row.get(0))?;
                    Ok((sources, files))
                })
                .expect("row counts should be readable")
        }

        fn stored_path(&self, source_id: &str) -> PathBuf {
            self.store
                .root()
                .join("sources")
                .join(source_id)
                .join(ORIGINAL_FILE)
        }
    }

    fn imported_id(result: ImportResult) -> String {
        match result {
            ImportResult::Imported { source_id, .. } => source_id,
            other => panic!("expected an import, got {other:?}"),
        }
    }

    #[test]
    fn imports_the_fixture_and_writes_matching_rows_and_file() {
        let env = Env::new("import-fixture");
        let pdf = fixture_pdf(env.temp.path());
        let source_bytes = fs::read(&pdf).expect("the fixture should be readable");
        let expected_hash = hash_bytes(&source_bytes);

        let source_id = imported_id(
            import_pdf_into(&env.db, &env.store, &pdf).expect("the first import should succeed"),
        );

        let (title, content_hash, reading_status, metadata_incomplete, added_at, updated_at) = env
            .db
            .with_connection(|connection| {
                let row = connection.query_row(
                    "SELECT title, content_hash, reading_status, metadata_incomplete,
                            added_at, updated_at
                     FROM sources WHERE id = ?1",
                    [&source_id],
                    |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, String>(1)?,
                            row.get::<_, String>(2)?,
                            row.get::<_, i64>(3)?,
                            row.get::<_, String>(4)?,
                            row.get::<_, String>(5)?,
                        ))
                    },
                )?;
                Ok(row)
            })
            .expect("the sources row should be readable");

        assert_eq!(title, "E10");
        assert_eq!(content_hash, expected_hash);
        assert_eq!(reading_status, "unread");
        assert_eq!(metadata_incomplete, 1);
        assert!(added_at.ends_with('Z'), "added_at is not UTC: {added_at}");
        assert_eq!(added_at, updated_at);

        let (file_sha256, bytes, rel_path, mime, role) = env
            .db
            .with_connection(|connection| {
                let row = connection.query_row(
                    "SELECT sha256, bytes, rel_path, mime, role
                     FROM source_files WHERE source_id = ?1",
                    [&source_id],
                    |row| {
                        Ok((
                            row.get::<_, String>(0)?,
                            row.get::<_, i64>(1)?,
                            row.get::<_, String>(2)?,
                            row.get::<_, String>(3)?,
                            row.get::<_, String>(4)?,
                        ))
                    },
                )?;
                Ok(row)
            })
            .expect("the source_files row should be readable");

        assert_eq!(file_sha256, expected_hash);
        assert_eq!(bytes, source_bytes.len() as i64);
        assert_eq!(rel_path, format!("sources/{source_id}/original.pdf"));
        assert_eq!(mime, "application/pdf");
        assert_eq!(role, "original");

        let stored = env.stored_path(&source_id);
        assert!(
            stored.is_file(),
            "the copied PDF should exist at {stored:?}"
        );
        assert_eq!(
            fs::read(&stored).expect("the stored PDF should be readable"),
            source_bytes
        );
    }

    #[test]
    fn records_the_digest_and_size_of_the_stored_copy() {
        let env = Env::new("import-stored-hash");
        let pdf = fixture_pdf(env.temp.path());
        let source_id = imported_id(
            import_pdf_into(&env.db, &env.store, &pdf).expect("the import should succeed"),
        );

        // The row must describe the bytes under `sources/<id>/`, which is what
        // `copy_from_hashed` digests as it writes. A source edited between the
        // duplicate-check hash and the copy must not be recorded under the
        // stale digest.
        let stored = fs::read(env.stored_path(&source_id)).expect("the copy should exist");
        let (sha256, bytes) = env
            .db
            .with_connection(|connection| {
                Ok(connection.query_row(
                    "SELECT sha256, bytes FROM source_files WHERE source_id = ?1",
                    [&source_id],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
                )?)
            })
            .expect("the file row should be readable");

        assert_eq!(sha256, hash_bytes(&stored));
        assert_eq!(bytes, stored.len() as i64);
    }

    #[test]
    fn reimporting_the_same_bytes_reports_a_duplicate_without_copying() {
        let env = Env::new("import-duplicate");
        let pdf = fixture_pdf(env.temp.path());
        let source_id = imported_id(
            import_pdf_into(&env.db, &env.store, &pdf).expect("the first import should succeed"),
        );

        // Remove the stored bytes to prove a duplicate is detected before copying.
        env.store
            .delete_source(&source_id)
            .expect("the stored source should be removable");
        assert!(!env.stored_path(&source_id).exists());

        let second = import_pdf_into(&env.db, &env.store, &pdf).expect("the re-import should work");

        assert_eq!(
            second,
            ImportResult::Duplicate {
                source_id: source_id.clone()
            }
        );
        assert_eq!(env.counts(), (1, 1), "a duplicate must add no rows");
        assert!(
            !env.stored_path(&source_id).exists(),
            "a duplicate must not copy the file again"
        );
    }

    #[test]
    fn warns_on_an_encrypted_pdf_without_failing_the_import() {
        let env = Env::new("import-encrypted");
        let path = env.temp.join("encrypted.pdf");
        let bytes = b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Encrypt 9 0 R >>\n%%EOF\n";
        fs::write(&path, bytes).expect("the fixture should be writable");

        let result =
            import_pdf_into(&env.db, &env.store, &path).expect("an encrypted PDF still imports");

        assert_eq!(
            result,
            ImportResult::Imported {
                source_id: imported_id(result.clone()),
                warning: Some(ImportWarning::Encrypted),
            }
        );
        assert_eq!(env.counts(), (1, 1));
    }

    #[test]
    fn serialises_the_encrypted_warning_as_a_lowercase_kind() {
        let value = serde_json::to_value(ImportResult::Imported {
            source_id: "src-1".to_string(),
            warning: Some(ImportWarning::Encrypted),
        })
        .expect("the result should serialise");
        assert_eq!(value["status"], "imported");
        assert_eq!(value["sourceId"], "src-1");
        assert_eq!(value["warning"], "encrypted");

        let plain = serde_json::to_value(ImportResult::Imported {
            source_id: "src-1".to_string(),
            warning: None,
        })
        .expect("the result should serialise");
        assert!(plain.get("warning").is_none(), "no warning key when clear");
    }

    #[test]
    fn rejects_a_non_pdf_extension() {
        let env = Env::new("import-extension");
        let path = env.temp.join("notes.txt");
        fs::write(&path, b"not a pdf").expect("the text file should be writable");

        let error =
            import_pdf_into(&env.db, &env.store, &path).expect_err("a text file must be rejected");

        assert_eq!(error.code, ErrorCode::Validation);
        assert_eq!(env.counts(), (0, 0));
    }

    #[test]
    fn reports_a_missing_file_as_not_found() {
        let env = Env::new("import-missing");
        let path = env.temp.join("missing.pdf");

        let error = import_pdf_into(&env.db, &env.store, &path)
            .expect_err("a missing file must be reported");

        assert_eq!(error.code, ErrorCode::NotFound);
    }

    #[test]
    fn rejects_a_relative_path_and_an_empty_pdf() {
        let env = Env::new("import-relative");

        let relative = import_pdf_into(&env.db, &env.store, Path::new("E10.pdf"))
            .expect_err("a relative path must be rejected");
        assert_eq!(relative.code, ErrorCode::Validation);

        let empty = env.temp.join("empty.pdf");
        fs::write(&empty, b"").expect("the empty file should be writable");
        let empty_error = import_pdf_into(&env.db, &env.store, &empty)
            .expect_err("an empty file must be rejected");
        assert_eq!(empty_error.code, ErrorCode::Validation);
    }
}
