//! Export read model and native file writes.
//!
//! `sources_csl_list` is the read side of export: one live source per row with
//! its stored `cite_key` and canonical `csl_json`, optionally scoped to a
//! project. `export_save` is the write side: the renderer renders a file and the
//! shell writes it atomically, so a crash or a rejected write never truncates an
//! existing export.
//!
//! Payloads and results are mirrored by the `cslSourceRowSchema`,
//! `exportSavePayloadSchema`, and `exportSaveResultSchema` schemas in
//! `src/services/contracts.ts`.

use std::fs::OpenOptions;
use std::io::{self, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use serde_json::json;
use tauri::State;

use crate::db::sources_list::{self, CslSourceRow};
use crate::db::Db;
use crate::error::CommandError;

/// Largest export body the shell writes. Mirrors `EXPORT_CONTENTS_MAX_BYTES` in
/// `src/services/contracts.ts`.
pub const EXPORT_CONTENTS_MAX_BYTES: usize = 16 * 1024 * 1024;

/// `export_save` result; mirrors `exportSaveResultSchema`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportSaveResult {
    pub path: String,
    pub bytes: i64,
}

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Live sources with their canonical CSL record, whole library or one project.
///
/// An empty `projectId` is a validation error rather than "all live": a caller
/// that meant one project must not silently export the entire library. An
/// unknown id is `E_NOT_FOUND` (see `db::sources_list::list_csl_sources`).
#[tauri::command]
pub fn sources_csl_list(
    db: State<'_, Db>,
    project_id: Option<String>,
) -> Result<Vec<CslSourceRow>, CommandError> {
    sources_csl_list_into(db.inner(), project_id.as_deref())
}

pub(crate) fn sources_csl_list_into(
    db: &Db,
    project_id: Option<&str>,
) -> Result<Vec<CslSourceRow>, CommandError> {
    let project_id = match project_id {
        Some(value) => {
            let trimmed = value.trim();
            if trimmed.is_empty() {
                return Err(CommandError::validation(
                    "A project id is required when a project scope is requested.",
                )
                .with_details(json!({ "field": "projectId" })));
            }
            Some(trimmed)
        }
        None => None,
    };

    db.with_connection(|connection| Ok(sources_list::list_csl_sources(connection, project_id)))
        .map_err(|error| {
            CommandError::internal("The library database could not read the CSL records.")
                .with_details(json!({ "reason": error.to_string() }))
        })?
        .map_err(CommandError::from)
}

/// Writes one rendered export to an absolute path, replacing the target only
/// once the new bytes are safely on disk.
#[tauri::command]
pub fn export_save(path: String, contents: String) -> Result<ExportSaveResult, CommandError> {
    export_save_into(&path, &contents)
}

/// Validates the target and body, then performs the atomic write.
///
/// The path must be absolute, end in a file name with no `..` segment, not be a
/// directory, and sit in an existing directory. The 16 MiB cap applies to the
/// UTF-8 body. Write failures are `E_IO`; validation failures are `E_VALIDATION`
/// with `field: "path"` or `"contents"`.
pub(crate) fn export_save_into(
    path: &str,
    contents: &str,
) -> Result<ExportSaveResult, CommandError> {
    let path = validate_export_path(path)?;
    if contents.len() > EXPORT_CONTENTS_MAX_BYTES {
        return Err(CommandError::validation(format!(
            "An export is limited to {EXPORT_CONTENTS_MAX_BYTES} bytes."
        ))
        .with_details(json!({
            "field": "contents",
            "max": EXPORT_CONTENTS_MAX_BYTES,
        })));
    }

    let bytes = write_atomic(&path, contents.as_bytes())
        .map_err(|error| CommandError::io(format!("The export could not be written: {error}")))?;

    Ok(ExportSaveResult {
        path: path.to_string_lossy().into_owned(),
        bytes,
    })
}

fn invalid_path(message: &str) -> CommandError {
    CommandError::validation(message).with_details(json!({ "field": "path" }))
}

/// Rejects anything that would let the renderer write outside the file it named.
fn validate_export_path(raw: &str) -> Result<PathBuf, CommandError> {
    if raw.trim().is_empty() {
        return Err(invalid_path("An export path is required."));
    }

    let path = PathBuf::from(raw);
    if !path.is_absolute() {
        return Err(invalid_path("The export path must be absolute."));
    }
    if path
        .components()
        .any(|component| matches!(component, Component::ParentDir))
    {
        return Err(invalid_path(
            "The export path cannot contain \"..\" segments.",
        ));
    }
    if raw.ends_with('/') || raw.ends_with('\\') || path.file_name().is_none() {
        return Err(invalid_path(
            "The export path must name a file, not a directory.",
        ));
    }
    if path.is_dir() {
        return Err(invalid_path(
            "The export path must name a file, not a directory.",
        ));
    }
    let Some(parent) = path.parent() else {
        return Err(invalid_path(
            "The export path must name a file inside an existing folder.",
        ));
    };
    if !parent.is_dir() {
        return Err(invalid_path(
            "The export folder does not exist or is not a directory.",
        ));
    }

    Ok(path)
}

/// Writes `contents` through a sibling temp file and renames it over `path`.
fn write_atomic(path: &Path, contents: &[u8]) -> io::Result<i64> {
    write_atomic_in(path, contents, |_| Ok(()))
}

/// [`write_atomic`] with the step between the temp flush and the rename exposed
/// so tests can inject a failure and assert the cleanup path.
fn write_atomic_in<F>(path: &Path, contents: &[u8], before_rename: F) -> io::Result<i64>
where
    F: FnOnce(&Path) -> io::Result<()>,
{
    let parent = path.parent().ok_or_else(|| {
        io::Error::new(io::ErrorKind::InvalidInput, "the export path has no parent")
    })?;
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "the export path has no file name",
            )
        })?;

    let unique = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or(0);
    let temp_path = parent.join(format!(
        ".{file_name}.{}.{nanos}.{unique}.tmp",
        std::process::id()
    ));

    let outcome = (|| -> io::Result<()> {
        // `create_new` never adopts an existing (possibly planted) temp file.
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp_path)?;
        file.write_all(contents)?;
        file.sync_all()?;
        // Windows cannot rename a file while this handle is open.
        drop(file);

        before_rename(&temp_path)?;
        std::fs::rename(&temp_path, path)?;
        Ok(())
    })();

    match outcome {
        Ok(()) => Ok(i64::try_from(contents.len()).unwrap_or(i64::MAX)),
        Err(error) => {
            // The target was never touched: only the temp file can exist.
            let _ = std::fs::remove_file(&temp_path);
            Err(error)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::projects::ProjectError;
    use crate::db::{Db, DB_FILE_NAME};
    use crate::error::ErrorCode;
    use crate::testing::TempDir;
    use std::fs;
    use std::path::PathBuf;

    fn temp_dir() -> TempDir {
        TempDir::new("export")
    }

    fn path_string(path: &Path) -> String {
        path.to_str().expect("the temp path is UTF-8").to_string()
    }

    fn temp_files(directory: &Path) -> Vec<PathBuf> {
        fs::read_dir(directory)
            .expect("the temp directory should be readable")
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.path())
            .filter(|path| {
                path.file_name()
                    .and_then(|name| name.to_str())
                    .is_some_and(|name| name.ends_with(".tmp"))
            })
            .collect()
    }

    #[test]
    fn writes_a_new_file_and_reports_its_size() {
        let temp = temp_dir();
        let path = temp.join("references.bib");

        let result = export_save_into(&path_string(&path), "@book{one}\n")
            .expect("the export should be written");

        assert_eq!(result.path, path_string(&path));
        assert_eq!(result.bytes, 11);
        assert_eq!(
            fs::read_to_string(&path).expect("the export should be readable"),
            "@book{one}\n"
        );
        assert!(temp_files(temp.path()).is_empty(), "no temp file is left");
    }

    #[test]
    fn overwrites_atomically_and_keeps_the_old_file_until_success() {
        let temp = temp_dir();
        let path = temp.join("references.bib");
        fs::write(&path, "old export").expect("the old export should be writable");

        let result =
            export_save_into(&path_string(&path), "new export").expect("the overwrite should run");

        assert_eq!(result.bytes, 10);
        assert_eq!(
            fs::read_to_string(&path).expect("the new export should be readable"),
            "new export"
        );
        assert!(temp_files(temp.path()).is_empty());
    }

    #[test]
    fn a_failure_before_the_rename_leaves_the_old_file_and_no_temp() {
        let temp = temp_dir();
        let path = temp.join("references.bib");
        fs::write(&path, "old export").expect("the old export should be writable");

        let outcome = write_atomic_in(&path, b"new export", |_| {
            Err(io::Error::other("simulated storage failure"))
        });

        assert!(outcome.is_err(), "the injected failure must surface");
        assert_eq!(
            fs::read_to_string(&path).expect("the old export should survive"),
            "old export"
        );
        assert!(
            temp_files(temp.path()).is_empty(),
            "the failed write must remove its temp file"
        );
    }

    #[test]
    fn rejects_relative_paths_traversal_and_directories() {
        let temp = temp_dir();
        let directory = temp.join("folder");
        fs::create_dir(&directory).expect("the directory should be creatable");

        let traversal = format!("{}\\..\\escape.bib", directory.display());
        let cases: Vec<String> = vec![
            "references.bib".to_string(),
            String::new(),
            traversal,
            path_string(&directory),
            format!("{}\\", path_string(&directory)),
            path_string(&temp.join("missing").join("out.bib")),
        ];

        for path in cases {
            let error =
                export_save_into(&path, "body").expect_err("an invalid export path must fail");

            assert_eq!(error.code, ErrorCode::Validation, "accepted {path}");
            assert_eq!(error.details, Some(json!({ "field": "path" })));
        }
    }

    #[test]
    fn rejects_a_body_over_the_cap_before_writing() {
        let temp = temp_dir();
        let path = temp.join("huge.bib");
        let body = "x".repeat(EXPORT_CONTENTS_MAX_BYTES + 1);

        let error = export_save_into(&path_string(&path), &body)
            .expect_err("an over-cap body must be rejected");

        assert_eq!(error.code, ErrorCode::Validation);
        assert_eq!(
            error.details,
            Some(json!({ "field": "contents", "max": EXPORT_CONTENTS_MAX_BYTES }))
        );
        assert!(!path.exists(), "a rejected body writes nothing");
    }

    fn open_db(prefix: &str) -> (TempDir, Db) {
        let temp = TempDir::new(prefix);
        let db = Db::open(temp.join(DB_FILE_NAME)).expect("the database should open");
        (temp, db)
    }

    fn insert_source(db: &Db, id: &str) {
        db.with_connection(|connection| {
            connection.execute(
                "INSERT INTO sources (id, csl_json, cite_key, title)
                 VALUES (?1, '{\"type\":\"book\",\"title\":\"A paper\"}', ?2, 'A paper')",
                [id, &format!("key-{id}")],
            )?;
            Ok(())
        })
        .expect("the source row should insert");
    }

    #[test]
    fn csl_list_rejects_a_blank_project_and_reports_an_unknown_one() {
        let (_temp, db) = open_db("export-csl-command");
        insert_source(&db, "src-1");

        let blank = sources_csl_list_into(&db, Some("  "))
            .expect_err("a blank project id must not mean the whole library");
        assert_eq!(blank.code, ErrorCode::Validation);
        assert_eq!(blank.details, Some(json!({ "field": "projectId" })));

        let unknown = sources_csl_list_into(&db, Some("missing"))
            .expect_err("an unknown project must be reported");
        assert_eq!(unknown.code, ErrorCode::NotFound);

        let all = sources_csl_list_into(&db, None).expect("the unscoped list should read");
        assert_eq!(all.len(), 1);
        assert_eq!(all[0].source_id, "src-1");
        assert_eq!(all[0].cite_key, "key-src-1");

        // The database layer keeps its own NotFound vocabulary; the command maps
        // it to the shared error code.
        let db_error = db
            .with_connection(|connection| {
                Ok(sources_list::list_csl_sources(connection, Some("missing")))
            })
            .expect("the connection should be available")
            .expect_err("the unknown project is still unknown");
        assert!(matches!(db_error, ProjectError::NotFound(_)));
    }
}
