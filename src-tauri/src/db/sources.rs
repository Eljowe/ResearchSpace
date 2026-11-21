//! Row access for `sources` and `source_files`.
//!
//! Import writes both rows in one transaction: a source without its file row,
//! or a file row pointing at a source that was rolled back, is never visible.
//! Columns follow `docs/DATA-MODEL.md` section 2, which is normative.

use rusqlite::{named_params, Connection, OptionalExtension};

use super::DbError;

/// One PDF import, ready to become a `sources` row plus its `source_files` row.
pub struct ImportedSource<'a> {
    /// `sources.id`.
    pub id: &'a str,
    /// `source_files.id`; separate from the source id so later files can join.
    pub file_id: &'a str,
    /// Display title, derived from the file name until metadata arrives.
    pub title: &'a str,
    /// Minimal CSL-JSON; `csl_json` is authoritative for bibliographic data.
    pub csl_json: &'a str,
    /// Placeholder cite key; M1-02 replaces it once metadata exists.
    pub cite_key: &'a str,
    /// Lowercase hexadecimal SHA-256 of the PDF bytes.
    pub content_hash: &'a str,
    /// Path relative to the app data dir: `sources/<id>/original.pdf`.
    pub rel_path: &'a str,
    /// Size of the stored file in bytes.
    pub bytes: i64,
}

/// Returns the id of a live import with `content_hash`, if any.
///
/// Soft-deleted sources still count: their file row keeps the unique
/// `source_files.sha256` index, so re-importing the same bytes would fail.
pub fn find_source_id_by_content_hash(
    connection: &Connection,
    content_hash: &str,
) -> Result<Option<String>, DbError> {
    let source_id = connection
        .query_row(
            "SELECT id FROM sources WHERE content_hash = :content_hash ORDER BY added_at LIMIT 1",
            named_params! { ":content_hash": content_hash },
            |row| row.get(0),
        )
        .optional()?;
    Ok(source_id)
}

/// Inserts the `sources` and `source_files` rows in one transaction.
///
/// The row starts with no metadata (`metadata_incomplete = 1`,
/// `reading_status = 'unread'`); M1-01/M1-02 fill in CSL and derived columns.
pub fn insert_imported_source(
    connection: &Connection,
    record: &ImportedSource<'_>,
) -> Result<(), DbError> {
    let transaction = connection.unchecked_transaction()?;

    // One timestamp for both rows, in the format SQLite uses everywhere else.
    let timestamp: String =
        transaction.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |row| {
            row.get(0)
        })?;

    transaction.execute(
        "INSERT INTO sources (
             id, csl_json, cite_key, title, authors_text, content_hash, page_count,
             metadata_incomplete, reading_status, added_at, updated_at
         ) VALUES (
             :id, :csl_json, :cite_key, :title, '', :content_hash, NULL,
             1, 'unread', :added_at, :updated_at
         )",
        named_params! {
            ":id": record.id,
            ":csl_json": record.csl_json,
            ":cite_key": record.cite_key,
            ":title": record.title,
            ":content_hash": record.content_hash,
            ":added_at": timestamp,
            ":updated_at": timestamp,
        },
    )?;

    transaction.execute(
        "INSERT INTO source_files (
             id, source_id, role, rel_path, sha256, bytes, mime, imported_at
         ) VALUES (
             :file_id, :source_id, 'original', :rel_path, :sha256, :bytes,
             'application/pdf', :imported_at
         )",
        named_params! {
            ":file_id": record.file_id,
            ":source_id": record.id,
            ":rel_path": record.rel_path,
            ":sha256": record.content_hash,
            ":bytes": record.bytes,
            ":imported_at": timestamp,
        },
    )?;

    transaction.commit()?;
    Ok(())
}
