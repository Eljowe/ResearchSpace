//! Metadata, list, status, and stored-PDF commands.
//!
//! `update_source_metadata` validates the CSL record and updates the row in one
//! transaction below the command layer. The payload and result are mirrored by
//! `updateSourceMetadataPayloadSchema` and `sourceMetadataSchema` in
//! `src/services/contracts.ts`.
//!
//! `source_pdf_read` is the read path for the reader: it resolves the source's
//! stored file row, reads those bytes through the guarded [`Store`], and returns
//! them base64-encoded (the renderer parses every IPC response as JSON, so a raw
//! byte array would not survive `invoke`). Its payload and result are mirrored
//! by `sourcePdfReadPayloadSchema` and `sourcePdfReadResultSchema`.
//!
//! `source_delete` soft-deletes one paper: the row keeps `deleted_at`, while the
//! `sources/<id>/` tree and every dependent row stay for `maintenance.purge`.

use rusqlite::{named_params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::{json, Value};
use tauri::{Manager, State};

use crate::commands::import::MAX_PDF_BYTES;
use crate::db::sources::{self, SourceDeleteError, SourceMetadataError, SourceMetadataRow};
use crate::db::sources_list::{
    self, ReadingStatus, SortOrder, SourceLastReadRow, SourceListRow, SourceReadingStatusRow,
    SourceSort, SourceStatusError,
};
use crate::db::{Db, DbError};
use crate::error::CommandError;
use crate::store::{paths, Store, SOURCES_DIR};

/// `update_source_metadata` result: the updated row wrapped in `{ source }`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct UpdateSourceMetadataResult {
    pub source: SourceMetadataRow,
}

#[tauri::command]
pub fn update_source_metadata(
    db: State<'_, Db>,
    source_id: String,
    csl: Value,
) -> Result<UpdateSourceMetadataResult, CommandError> {
    if source_id.trim().is_empty() {
        return Err(CommandError::validation("A source id is required.")
            .with_details(serde_json::json!({ "field": "sourceId" })));
    }

    let outcome = db
        .with_connection(|connection| {
            Ok(sources::update_source_metadata(
                connection, &source_id, &csl,
            ))
        })
        .map_err(|error| {
            CommandError::internal("The library database could not update the metadata.")
                .with_details(serde_json::json!({ "reason": error.to_string() }))
        })?;
    let source = outcome.map_err(CommandError::from)?;

    Ok(UpdateSourceMetadataResult { source })
}

/// `sources_list` result; mirrors `sourceListResultSchema` in
/// `src/services/contracts.ts`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SourcesListResult {
    pub rows: Vec<SourceListRow>,
}

/// `source_reading_status_set` result: the stored row wrapped in `{ source }`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SourceReadingStatusResult {
    pub source: SourceReadingStatusRow,
}

/// `source_delete` result; mirrors `sourceDeleteResultSchema` in
/// `src/services/contracts.ts`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceDeleteResult {
    pub source_id: String,
}

fn database_error(error: DbError) -> CommandError {
    CommandError::internal("The library database could not complete the request.")
        .with_details(json!({ "reason": error.to_string() }))
}

fn invalid_field(field: &str, message: &str) -> CommandError {
    CommandError::validation(message).with_details(json!({ "field": field }))
}

/// Lists live sources for the library table with optional status, tag, and
/// project filters. Sorting and filtering happen in SQLite; the derived
/// columns are read without loading `csl_json` for every row. An unknown
/// `project_id` yields an empty list, not an error.
#[tauri::command]
pub fn sources_list(
    db: State<'_, Db>,
    sort: Option<String>,
    order: Option<String>,
    reading_status: Option<String>,
    tag: Option<String>,
    project_id: Option<String>,
) -> Result<SourcesListResult, CommandError> {
    let sort = match sort.as_deref() {
        None => SourceSort::Added,
        Some(value) => SourceSort::parse(value)
            .ok_or_else(|| invalid_field("sort", "The sort must be added, year, or title."))?,
    };

    let order = match order.as_deref() {
        None => sort.default_order(),
        Some(value) => SortOrder::parse(value)
            .ok_or_else(|| invalid_field("order", "The order must be asc or desc."))?,
    };

    let status = match reading_status.as_deref() {
        None => None,
        Some(value) => Some(ReadingStatus::parse(value).ok_or_else(|| {
            invalid_field(
                "readingStatus",
                "The reading status must be unread, skimming, or read.",
            )
        })?),
    };

    let tag = tag
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let project_id = project_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());

    let rows = db
        .with_connection(|connection| {
            sources_list::list_sources(connection, sort, order, status, tag, project_id)
        })
        .map_err(database_error)?;

    Ok(SourcesListResult { rows })
}

/// Parses the wire value for `source_reading_status_set`. Unknown values are a
/// validation error and never reach the database.
fn parse_reading_status(value: &str) -> Result<ReadingStatus, CommandError> {
    ReadingStatus::parse(value.trim()).ok_or_else(|| {
        invalid_field(
            "status",
            "The reading status must be unread, skimming, or read.",
        )
    })
}

/// Sets one source's reading status.
///
/// Automatic reports (`manual` absent or `false`) never downgrade: a lower
/// request returns the stored status unchanged. `manual: true` is the user's
/// explicit choice and writes the requested status in either direction.
#[tauri::command]
pub fn source_reading_status_set(
    db: State<'_, Db>,
    source_id: String,
    status: String,
    manual: Option<bool>,
) -> Result<SourceReadingStatusResult, CommandError> {
    let source = set_reading_status_into(db.inner(), &source_id, &status, manual.unwrap_or(false))?;

    Ok(SourceReadingStatusResult { source })
}

/// Validates the id and status, then applies the monotonic or manual write.
pub(crate) fn set_reading_status_into(
    db: &Db,
    source_id: &str,
    status: &str,
    manual: bool,
) -> Result<SourceReadingStatusRow, CommandError> {
    let source_id = source_id.trim();
    if source_id.is_empty() {
        return Err(invalid_field("sourceId", "A source id is required."));
    }

    let status = parse_reading_status(status)?;

    db.with_connection(|connection| {
        Ok(sources_list::set_reading_status(
            connection, source_id, status, manual,
        ))
    })
    .map_err(database_error)?
    .map_err(CommandError::from)
}

/// Records that the reader opened one paper.
///
/// The timestamp is written once per open, not on scroll, so the library's
/// last-read sort stays stable. The result is `{ id, lastReadAt }`; mirrors
/// `sourceLastReadSetResultSchema` in `src/services/contracts.ts`.
#[tauri::command]
pub fn source_last_read_set(
    db: State<'_, Db>,
    id: String,
) -> Result<SourceLastReadRow, CommandError> {
    set_last_read_into(db.inner(), &id)
}

/// Validates the id, then stamps `last_read_at` with the current UTC time.
///
/// A blank id never reaches the database. An unknown or soft-deleted id is
/// `E_NOT_FOUND` through [`SourceStatusError`].
pub(crate) fn set_last_read_into(
    db: &Db,
    source_id: &str,
) -> Result<SourceLastReadRow, CommandError> {
    let source_id = source_id.trim();
    if source_id.is_empty() {
        return Err(invalid_field("id", "A source id is required."));
    }

    db.with_connection(|connection| Ok(sources_list::set_last_read(connection, source_id)))
        .map_err(database_error)?
        .map_err(CommandError::from)
}

/// Soft-deletes one paper; its files stay on disk for `maintenance.purge`.
#[tauri::command]
pub fn source_delete(
    db: State<'_, Db>,
    source_id: String,
) -> Result<SourceDeleteResult, CommandError> {
    delete_source_into(db.inner(), &source_id)
}

/// Validates the id with the store path guard, then soft-deletes the row.
///
/// The id is checked before any database access; a source that is unknown or
/// already deleted is `E_NOT_FOUND`. Nothing under `sources/<id>/` is removed.
pub(crate) fn delete_source_into(
    db: &Db,
    source_id: &str,
) -> Result<SourceDeleteResult, CommandError> {
    let source_id = source_id.trim();
    paths::validate_segment(source_id, "source id").map_err(|error| {
        invalid_field(
            "sourceId",
            &format!("That source id is not valid: {error}."),
        )
    })?;

    db.with_connection(|connection| Ok(sources::soft_delete_source(connection, source_id)))
        .map_err(database_error)?
        .map_err(CommandError::from)?;

    Ok(SourceDeleteResult {
        source_id: source_id.to_string(),
    })
}

/// `source_pdf_read` result. Mirrors `sourcePdfReadResultSchema` in
/// `src/services/contracts.ts`.
///
/// `bytes_base64` keeps the PDF inside JSON: `invoke` zod-parses every response,
/// so raw bytes would have to travel as a number array and be re-encoded anyway.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourcePdfResult {
    pub bytes_base64: String,
    pub sha256: String,
    pub bytes: i64,
}

/// Reads one source's active stored PDF back for the reader.
#[tauri::command]
pub async fn source_pdf_read(
    app: tauri::AppHandle,
    source_id: String,
) -> Result<SourcePdfResult, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let data_dir = app.path().app_data_dir().map_err(|error| {
            CommandError::internal(format!("Cannot resolve the app data directory: {error}"))
        })?;
        let store = Store::open(data_dir)?;
        read_source_pdf_into(app.state::<Db>().inner(), &store, &source_id)
    })
    .await
    .map_err(|error| CommandError::internal(format!("The PDF read task failed: {error}")))?
}

/// One `source_files` row as the read path needs it.
struct ActiveSourceFile {
    rel_path: String,
    sha256: String,
    bytes: i64,
}

/// Resolves the file row the reader opens: the live source's preferred file,
/// original first, then converted, OCR, and supplemental copies.
fn active_source_file(
    connection: &Connection,
    source_id: &str,
) -> Result<Option<ActiveSourceFile>, DbError> {
    let file = connection
        .query_row(
            "SELECT f.rel_path, f.sha256, f.bytes
               FROM source_files f
               JOIN sources s ON s.id = f.source_id
              WHERE f.source_id = :source_id
                AND s.deleted_at IS NULL
              ORDER BY CASE f.role
                         WHEN 'original' THEN 0
                         WHEN 'converted' THEN 1
                         WHEN 'ocr' THEN 2
                         ELSE 3
                       END,
                       f.imported_at
              LIMIT 1",
            named_params! { ":source_id": source_id },
            |row| {
                Ok(ActiveSourceFile {
                    rel_path: row.get(0)?,
                    sha256: row.get(1)?,
                    bytes: row.get(2)?,
                })
            },
        )
        .optional()?;
    Ok(file)
}

/// Validates the id, resolves the row, and reads the bytes through the store.
///
/// The id is checked before any database or disk access, and the stored
/// `rel_path` is stripped of its expected `sources/<id>/` prefix so only a
/// relative name is ever joined into a path; [`Store::read`] re-validates it.
/// The row's size is checked against the import cap before the bytes are read.
pub(crate) fn read_source_pdf_into(
    db: &Db,
    store: &Store,
    source_id: &str,
) -> Result<SourcePdfResult, CommandError> {
    paths::validate_segment(source_id, "source id").map_err(|error| {
        CommandError::validation(format!("That source id is not valid: {error}."))
            .with_details(json!({ "field": "sourceId" }))
    })?;

    let file = db
        .with_connection(|connection| active_source_file(connection, source_id))
        .map_err(database_error)?
        .ok_or_else(|| CommandError::not_found(format!("No stored PDF for source {source_id}.")))?;

    let cap = i64::try_from(MAX_PDF_BYTES).unwrap_or(i64::MAX);
    if file.bytes > cap {
        return Err(CommandError::io(
            "The stored PDF is larger than the 200 MB limit.",
        ));
    }

    let prefix = format!("{SOURCES_DIR}/{source_id}/");
    let relative = file.rel_path.strip_prefix(&prefix).ok_or_else(|| {
        CommandError::internal("The stored PDF path does not belong to its source.")
    })?;
    let bytes = store.read(source_id, relative)?;

    let read_bytes = i64::try_from(bytes.len())
        .map_err(|_| CommandError::io("The stored PDF is too large to read."))?;
    if read_bytes != file.bytes {
        return Err(CommandError::io(
            "The stored PDF does not match its recorded size.",
        ));
    }

    Ok(SourcePdfResult {
        bytes_base64: base64_encode(&bytes),
        sha256: file.sha256,
        bytes: read_bytes,
    })
}

/// Standard base64 with padding (RFC 4648 section 4).
///
/// The crate declares no base64 dependency and the IPC boundary needs text, so
/// the encoder is local to this module and covered by the published vectors.
fn base64_encode(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

    let mut encoded = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let first = chunk[0];
        let second = chunk.get(1).copied().unwrap_or(0);
        let third = chunk.get(2).copied().unwrap_or(0);

        encoded.push(ALPHABET[usize::from(first >> 2)] as char);
        encoded.push(ALPHABET[usize::from(((first & 0b11) << 4) | (second >> 4))] as char);
        if chunk.len() > 1 {
            encoded.push(ALPHABET[usize::from(((second & 0b1111) << 2) | (third >> 6))] as char);
        } else {
            encoded.push('=');
        }
        if chunk.len() > 2 {
            encoded.push(ALPHABET[usize::from(third & 0b111111)] as char);
        } else {
            encoded.push('=');
        }
    }
    encoded
}

impl From<SourceDeleteError> for CommandError {
    fn from(error: SourceDeleteError) -> Self {
        match error {
            SourceDeleteError::NotFound(id) => {
                CommandError::not_found(format!("No live source with id {id}."))
            }
            SourceDeleteError::Db(source) => {
                CommandError::internal("The library database could not delete the paper.")
                    .with_details(json!({ "reason": source.to_string() }))
            }
        }
    }
}

impl From<SourceStatusError> for CommandError {
    fn from(error: SourceStatusError) -> Self {
        match error {
            SourceStatusError::NotFound(id) => {
                CommandError::not_found(format!("No source with id {id}."))
            }
            SourceStatusError::Db(source) => {
                CommandError::internal("The library database could not set the reading status.")
                    .with_details(json!({ "reason": source.to_string() }))
            }
        }
    }
}

impl From<SourceMetadataError> for CommandError {
    fn from(error: SourceMetadataError) -> Self {
        match error {
            SourceMetadataError::Validation { field, message } => CommandError::validation(message)
                .with_details(serde_json::json!({ "field": field })),
            SourceMetadataError::NotFound(id) => {
                CommandError::not_found(format!("No source with id {id}."))
            }
            SourceMetadataError::Db(source) => {
                CommandError::internal("The library database could not update the metadata.")
                    .with_details(serde_json::json!({ "reason": source.to_string() }))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::ErrorCode;

    #[test]
    fn maps_validation_errors_to_the_validation_code_with_the_field() {
        let error = CommandError::from(SourceMetadataError::Validation {
            field: "issued.date-parts".to_string(),
            message: "The month must be between 1 and 12.".to_string(),
        });

        assert_eq!(error.code, ErrorCode::Validation);
        assert_eq!(
            error.details,
            Some(serde_json::json!({ "field": "issued.date-parts" }))
        );
    }

    #[test]
    fn maps_a_missing_source_to_not_found() {
        let error = CommandError::from(SourceMetadataError::NotFound("src-1".to_string()));

        assert_eq!(error.code, ErrorCode::NotFound);
        assert_eq!(error.message, "No source with id src-1.");
    }

    use crate::commands::import::{import_pdf_into, ImportResult};
    use crate::ingest::hash::hash_bytes;
    use crate::testing::TempDir;
    use std::fs;

    struct PdfEnv {
        temp: TempDir,
        db: Db,
        store: Store,
    }

    impl PdfEnv {
        fn new(prefix: &str) -> Self {
            let temp = TempDir::new(prefix);
            let db = Db::open(temp.join("researchspace.db")).expect("the database should open");
            let store = Store::open(temp.path()).expect("the store should open");
            Self { temp, db, store }
        }

        /// Imports one synthetic PDF and returns its id and bytes.
        fn import(&self) -> (String, Vec<u8>) {
            let path = self.temp.join("paper.pdf");
            let bytes: &[u8] = b"%PDF-1.4\n\
1 0 obj\n<< /Type /Catalog >>\nendobj\n\
trailer\n<< /Root 1 0 R >>\n%%EOF\n";
            fs::write(&path, bytes).expect("the fixture should be writable");

            let result = import_pdf_into(&self.db, &self.store, &path)
                .expect("the synthetic PDF should import");
            let ImportResult::Imported { source_id, .. } = result else {
                panic!("expected a fresh import, got {result:?}");
            };
            (source_id, bytes.to_vec())
        }
    }

    #[test]
    fn encodes_the_rfc_4648_vectors() {
        let cases: &[(&[u8], &str)] = &[
            (b"", ""),
            (b"f", "Zg=="),
            (b"fo", "Zm8="),
            (b"foo", "Zm9v"),
            (b"foob", "Zm9vYg=="),
            (b"fooba", "Zm9vYmE="),
            (b"foobar", "Zm9vYmFy"),
        ];

        for (input, expected) in cases {
            assert_eq!(base64_encode(input), *expected);
        }
    }

    #[test]
    fn reads_back_the_imported_pdf_with_its_hash_and_length() {
        let env = PdfEnv::new("source-pdf-read");
        let (source_id, stored) = env.import();

        let result = read_source_pdf_into(&env.db, &env.store, &source_id)
            .expect("the stored PDF should be readable");

        assert_eq!(result.bytes_base64, base64_encode(&stored));
        assert_eq!(result.sha256, hash_bytes(&stored));
        assert_eq!(
            result.bytes,
            i64::try_from(stored.len()).expect("size fits")
        );
        assert_eq!(
            result.bytes_base64.len(),
            stored.len().div_ceil(3) * 4,
            "base64 grows three bytes into four characters"
        );
    }

    #[test]
    fn reports_an_unknown_id_as_not_found() {
        let env = PdfEnv::new("source-pdf-unknown");

        let error =
            read_source_pdf_into(&env.db, &env.store, "0192f3a1-7c4b-7d2e-9f00-1a2b3c4d5e6f")
                .expect_err("an unknown id must be reported");

        assert_eq!(error.code, ErrorCode::NotFound);
    }

    #[test]
    fn rejects_traversal_and_absolute_ids_before_touching_storage() {
        let env = PdfEnv::new("source-pdf-invalid");

        for id in [
            "",
            "..",
            "../escape",
            "..\\escape",
            "a/b",
            "/etc/passwd",
            "C:\\Windows\\System32",
        ] {
            let error = read_source_pdf_into(&env.db, &env.store, id)
                .expect_err("an invalid id must be rejected");

            assert_eq!(error.code, ErrorCode::Validation, "accepted {id}");
            assert_eq!(
                error.details,
                Some(serde_json::json!({ "field": "sourceId" }))
            );
        }
    }

    #[test]
    fn hides_a_soft_deleted_source() {
        let env = PdfEnv::new("source-pdf-deleted");
        let (source_id, _) = env.import();

        env.db
            .with_connection(|connection| -> Result<(), DbError> {
                connection.execute(
                    "UPDATE sources
                        SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
                      WHERE id = ?1",
                    [&source_id],
                )?;
                Ok(())
            })
            .expect("the soft delete should succeed");

        let error = read_source_pdf_into(&env.db, &env.store, &source_id)
            .expect_err("a soft-deleted source must not be readable");

        assert_eq!(error.code, ErrorCode::NotFound);
    }

    #[test]
    fn refuses_an_over_cap_bytes_column_without_reading_the_file() {
        let env = PdfEnv::new("source-pdf-over-cap");
        let (source_id, _) = env.import();

        let over_cap = i64::try_from(MAX_PDF_BYTES).unwrap_or(i64::MAX) + 1;
        env.db
            .with_connection(|connection| -> Result<(), DbError> {
                connection.execute(
                    "UPDATE source_files SET bytes = ?1 WHERE source_id = ?2",
                    rusqlite::params![over_cap, &source_id],
                )?;
                Ok(())
            })
            .expect("the size update should succeed");

        // Remove the bytes: only a cap check that runs before the read explains
        // the error below.
        env.store
            .delete_source(&source_id)
            .expect("the stored source should be removable");

        let error = read_source_pdf_into(&env.db, &env.store, &source_id)
            .expect_err("an over-cap row must be refused");

        assert_eq!(error.code, ErrorCode::Io);
        assert!(
            error.message.contains("200 MB"),
            "unexpected message: {}",
            error.message
        );
    }

    fn listed(env: &PdfEnv, project: Option<&str>) -> Vec<String> {
        env.db
            .with_connection(|connection| {
                sources_list::list_sources(
                    connection,
                    SourceSort::Added,
                    SortOrder::Asc,
                    None,
                    None,
                    project,
                )
            })
            .expect("the list query should run")
            .into_iter()
            .map(|row| row.id)
            .collect()
    }

    fn searched(env: &PdfEnv, query: &str) -> Vec<String> {
        env.db
            .with_connection(|connection| {
                crate::db::search::search_all(connection, query, 10, None)
            })
            .expect("the search should run")
            .into_iter()
            .map(|hit| hit.id)
            .collect()
    }

    #[test]
    fn deleting_a_paper_removes_it_from_the_list_search_and_project_members() {
        let env = PdfEnv::new("source-delete-hides");
        let (source_id, _) = env.import();

        env.db
            .with_connection(|connection| -> Result<(), DbError> {
                crate::db::search::set_source_body(
                    connection,
                    &source_id,
                    "quantum routing apparatus",
                )?;
                connection.execute(
                    "INSERT INTO projects (id, name) VALUES ('prj-1', 'Thesis')",
                    [],
                )?;
                connection.execute(
                    "INSERT INTO project_sources (project_id, source_id) VALUES ('prj-1', ?1)",
                    [&source_id],
                )?;
                Ok(())
            })
            .expect("the search body and project should be seeded");

        assert_eq!(listed(&env, None), vec![source_id.clone()]);
        assert_eq!(searched(&env, "quantum"), vec![source_id.clone()]);
        assert_eq!(listed(&env, Some("prj-1")), vec![source_id.clone()]);

        delete_source_into(&env.db, &source_id).expect("the delete should succeed");

        assert!(listed(&env, None).is_empty(), "the library list hides it");
        assert!(
            searched(&env, "quantum").is_empty(),
            "the FTS row survives soft delete but must be joined out"
        );
        assert!(
            listed(&env, Some("prj-1")).is_empty(),
            "project membership hides it"
        );

        let projects = env
            .db
            .with_connection(|connection| crate::db::projects::list_projects(connection, false))
            .expect("the project list should run");
        assert_eq!(projects.len(), 1, "the project survives its last paper");
        assert_eq!(projects[0].source_count, 0);
    }

    #[test]
    fn deleting_a_paper_keeps_its_brief_and_notes_rows() {
        let env = PdfEnv::new("source-delete-keeps-rows");
        let (source_id, _) = env.import();

        env.db
            .with_connection(|connection| -> Result<(), DbError> {
                connection.execute(
                    "INSERT INTO briefs
                         (id, source_id, content_hash, prompt_version, model, status, file_path)
                     VALUES
                         ('brief-1', ?1, 'hash', 'brief@1', 'mock', 'ready', 'sources/brief.json')",
                    [&source_id],
                )?;
                connection.execute(
                    "INSERT INTO notes (id, title, body_md, source_id)
                     VALUES ('note-1', 'Reading log', 'kept', ?1)",
                    [&source_id],
                )?;
                Ok(())
            })
            .expect("the dependent rows should be seeded");

        delete_source_into(&env.db, &source_id).expect("the delete should succeed");

        let (briefs, notes): (i64, i64) = env
            .db
            .with_connection(|connection| {
                Ok((
                    connection.query_row(
                        "SELECT COUNT(*) FROM briefs WHERE source_id = ?1",
                        [&source_id],
                        |row| row.get(0),
                    )?,
                    connection.query_row(
                        "SELECT COUNT(*) FROM notes WHERE source_id = ?1",
                        [&source_id],
                        |row| row.get(0),
                    )?,
                ))
            })
            .expect("the dependent rows should be countable");
        assert_eq!(briefs, 1, "a brief row is not part of the delete");
        assert_eq!(notes, 1, "a note row is not part of the delete");
    }

    #[test]
    fn deleting_the_same_paper_twice_is_not_found() {
        let env = PdfEnv::new("source-delete-twice");
        let (source_id, _) = env.import();

        delete_source_into(&env.db, &source_id).expect("the first delete should succeed");

        let again = delete_source_into(&env.db, &source_id).expect_err("a repeat delete must fail");
        assert_eq!(again.code, ErrorCode::NotFound);

        let unknown = delete_source_into(&env.db, "0192f3a1-7c4b-7d2e-9f00-1a2b3c4d5e6f")
            .expect_err("an unknown id must fail");
        assert_eq!(unknown.code, ErrorCode::NotFound);
    }

    #[test]
    fn rejects_invalid_source_ids_before_deleting() {
        let env = PdfEnv::new("source-delete-invalid");

        for id in [
            "",
            " ",
            "..",
            "../escape",
            "..\\escape",
            "a/b",
            "/etc/passwd",
            "C:\\Windows\\System32",
        ] {
            let error = delete_source_into(&env.db, id).expect_err("an invalid id must fail");

            assert_eq!(error.code, ErrorCode::Validation, "accepted {id}");
            assert_eq!(
                error.details,
                Some(serde_json::json!({ "field": "sourceId" }))
            );
        }
    }

    #[test]
    fn reading_status_accepts_only_the_three_documented_values() {
        for value in ["unread", "skimming", "read", "  read  "] {
            assert!(
                parse_reading_status(value).is_ok(),
                "the documented value {value:?} was rejected"
            );
        }

        // `queued`/`running` belong to jobs and `archived` to projects; neither
        // is a reading status, and the write must not reach the database.
        for value in ["queued", "reading", "archived", "", "READ", "done"] {
            let error = parse_reading_status(value).expect_err("an unknown status must fail");

            assert_eq!(error.code, ErrorCode::Validation, "accepted {value:?}");
            assert_eq!(
                error.details,
                Some(serde_json::json!({ "field": "status" }))
            );
        }
    }

    #[test]
    fn automatic_status_reports_never_downgrade_but_a_manual_choice_does() {
        let env = PdfEnv::new("source-status-manual");
        let (source_id, _) = env.import();

        let read = set_reading_status_into(&env.db, &source_id, "read", false)
            .expect("the automatic upgrade should apply");
        assert_eq!(read.reading_status, ReadingStatus::Read);

        let kept = set_reading_status_into(&env.db, &source_id, "unread", false)
            .expect("an automatic downgrade is a no-op");
        assert_eq!(
            kept.reading_status,
            ReadingStatus::Read,
            "an automatic report must not undo a read"
        );

        let manual = set_reading_status_into(&env.db, &source_id, "unread", true)
            .expect("the manual downgrade should apply");
        assert_eq!(manual.reading_status, ReadingStatus::Unread);

        let stored: String = env
            .db
            .with_connection(|connection| {
                Ok(connection.query_row(
                    "SELECT reading_status FROM sources WHERE id = ?1",
                    [&source_id],
                    |row| row.get(0),
                )?)
            })
            .expect("the row should be readable");
        assert_eq!(stored, "unread", "the user's choice is stored exactly");

        let unknown = set_reading_status_into(&env.db, &source_id, "archived", true)
            .expect_err("an unknown status must fail even for a manual write");
        assert_eq!(unknown.code, ErrorCode::Validation);
    }

    fn stored_last_read(env: &PdfEnv, source_id: &str) -> Option<String> {
        env.db
            .with_connection(|connection| {
                Ok(connection.query_row(
                    "SELECT last_read_at FROM sources WHERE id = ?1",
                    [source_id],
                    |row| row.get(0),
                )?)
            })
            .expect("the row should be readable")
    }

    #[test]
    fn records_the_open_on_the_last_read_column() {
        let env = PdfEnv::new("source-last-read-set");
        let (source_id, _) = env.import();

        assert_eq!(stored_last_read(&env, &source_id), None, "never read yet");

        let result = set_last_read_into(&env.db, &source_id).expect("the open should be recorded");

        assert_eq!(result.id, source_id);
        assert!(
            result.last_read_at.ends_with('Z'),
            "the timestamp is UTC: {}",
            result.last_read_at
        );
        assert_eq!(
            stored_last_read(&env, &source_id),
            Some(result.last_read_at)
        );
    }

    #[test]
    fn setting_twice_moves_the_timestamp_forward() {
        let env = PdfEnv::new("source-last-read-again");
        let (source_id, _) = env.import();

        let first = set_last_read_into(&env.db, &source_id).expect("the first open should record");
        std::thread::sleep(std::time::Duration::from_millis(5));
        let second =
            set_last_read_into(&env.db, &source_id).expect("the second open should record");

        // ISO-8601 UTC sorts lexicographically, and the column keeps
        // millisecond precision, so a later open is a greater string.
        assert!(
            second.last_read_at > first.last_read_at,
            "{} did not advance past {}",
            second.last_read_at,
            first.last_read_at
        );
        assert_eq!(
            stored_last_read(&env, &source_id),
            Some(second.last_read_at)
        );
    }

    #[test]
    fn rejects_blank_unknown_and_deleted_ids_for_a_last_read_write() {
        let env = PdfEnv::new("source-last-read-invalid");
        let (source_id, _) = env.import();

        for id in ["", "   ", "\t\n"] {
            let error = set_last_read_into(&env.db, id).expect_err("a blank id must fail");
            assert_eq!(error.code, ErrorCode::Validation, "accepted {id:?}");
            assert_eq!(error.details, Some(serde_json::json!({ "field": "id" })));
        }

        let unknown = set_last_read_into(&env.db, "0192f3a1-7c4b-7d2e-9f00-1a2b3c4d5e6f")
            .expect_err("an unknown id must fail");
        assert_eq!(unknown.code, ErrorCode::NotFound);

        env.db
            .with_connection(|connection| -> Result<(), DbError> {
                connection.execute(
                    "UPDATE sources
                        SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
                      WHERE id = ?1",
                    [&source_id],
                )?;
                Ok(())
            })
            .expect("the soft delete should succeed");

        let deleted = set_last_read_into(&env.db, &source_id)
            .expect_err("a soft-deleted source must not record an open");
        assert_eq!(deleted.code, ErrorCode::NotFound);
        assert_eq!(
            stored_last_read(&env, &source_id),
            None,
            "nothing was written"
        );
    }
}
