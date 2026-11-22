//! Library-wide duplicate scan.
//!
//! `source_duplicates_scan` answers one question for the renderer's "Find
//! duplicates" action: for every live source, what DOI and what stored file hash
//! does the library hold? Grouping is pure and lives in
//! `src/services/duplicates.ts`; this module only reads, so the same scan serves
//! the dialog and any future report.
//!
//! The DOI comes from the derived column when set and from the CSL record
//! otherwise (older and hand-written rows), matching the lookup
//! [`crate::db::merge::duplicate_status`] uses. The hash is the source's
//! preferred `source_files.sha256`, original role first.
//!
//! The payload and result are mirrored by `sourceDuplicatesScanResultSchema` in
//! `src/services/contracts.ts`.

use rusqlite::Connection;
use serde::Serialize;
use tauri::State;

use crate::db::{Db, DbError};
use crate::error::CommandError;

/// One live source as the duplicate scan sees it. Mirrors `sourceDuplicateRowSchema`
/// in `src/services/contracts.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateScanRow {
    pub id: String,
    pub title: String,
    /// Derived `sources.doi`, falling back to the CSL `DOI`, in stored spelling.
    pub doi: Option<String>,
    /// The preferred stored file's SHA-256; `None` for a metadata-only source.
    pub content_hash: Option<String>,
}

/// `source_duplicates_scan` result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SourceDuplicatesScanResult {
    pub rows: Vec<DuplicateScanRow>,
}

/// Returns one row per live source, newest first.
#[tauri::command]
pub fn source_duplicates_scan(
    db: State<'_, Db>,
) -> Result<SourceDuplicatesScanResult, CommandError> {
    let rows = db.with_connection(scan_rows).map_err(database_error)?;
    Ok(SourceDuplicatesScanResult { rows })
}

/// Reads the scan rows. Soft-deleted sources are excluded: the library never
/// offers a paper it no longer shows.
fn scan_rows(connection: &Connection) -> Result<Vec<DuplicateScanRow>, DbError> {
    let mut statement = connection.prepare(
        "SELECT s.id,
                s.title,
                COALESCE(s.doi, json_extract(s.csl_json, '$.DOI')) AS doi,
                (SELECT f.sha256
                   FROM source_files f
                  WHERE f.source_id = s.id
                  ORDER BY CASE f.role WHEN 'original' THEN 0 ELSE 1 END,
                           f.imported_at
                  LIMIT 1) AS content_hash
           FROM sources s
          WHERE s.deleted_at IS NULL
          ORDER BY s.added_at DESC, s.id",
    )?;

    let rows = statement
        .query_map([], |row| {
            Ok(DuplicateScanRow {
                id: row.get(0)?,
                title: row.get(1)?,
                doi: row.get(2)?,
                content_hash: row.get(3)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

fn database_error(error: DbError) -> CommandError {
    CommandError::internal("The library database could not scan for duplicates.")
        .with_details(serde_json::json!({ "reason": error.to_string() }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{Db, DB_FILE_NAME};
    use crate::testing::TempDir;
    use rusqlite::params;
    use serde_json::json;
    use std::collections::HashMap;

    fn open(prefix: &str) -> (TempDir, Db) {
        let temp = TempDir::new(prefix);
        let db = Db::open(temp.join(DB_FILE_NAME)).expect("the database should open");
        (temp, db)
    }

    /// Seeds one source. `doi_column` is the derived column; `csl_doi` lands in
    /// the CSL record, which is how two live rows can share a DOI despite the
    /// unique index on the column.
    fn insert_source(
        db: &Db,
        id: &str,
        doi_column: Option<&str>,
        csl_doi: Option<&str>,
        deleted: bool,
    ) {
        let mut csl = json!({
            "id": id,
            "type": "article-journal",
            "title": format!("Paper {id}"),
        });
        if let Some(doi) = csl_doi {
            csl["DOI"] = json!(doi);
        }
        let csl_json = csl.to_string();
        let deleted_at = deleted.then_some("2026-11-21T10:00:00.000Z");

        db.with_connection(|connection| {
            connection.execute(
                "INSERT INTO sources (id, csl_json, cite_key, title, doi, deleted_at)
                 VALUES (:id, :csl_json, :cite_key, :title, :doi, :deleted_at)",
                params![
                    id,
                    csl_json,
                    format!("key-{id}"),
                    format!("Paper {id}"),
                    doi_column,
                    deleted_at
                ],
            )?;
            Ok(())
        })
        .expect("the source row should insert");
    }

    fn insert_file(db: &Db, file_id: &str, source_id: &str, role: &str, sha256: &str) {
        db.with_connection(|connection| {
            connection.execute(
                "INSERT INTO source_files (id, source_id, role, rel_path, sha256, bytes)
                 VALUES (?1, ?2, ?3, ?4, ?5, 10)",
                params![
                    file_id,
                    source_id,
                    role,
                    format!("sources/{source_id}/{role}.pdf"),
                    sha256
                ],
            )?;
            Ok(())
        })
        .expect("the file row should insert");
    }

    fn rows(db: &Db) -> Vec<DuplicateScanRow> {
        db.with_connection(scan_rows).expect("the scan should read")
    }

    fn by_id(rows: &[DuplicateScanRow]) -> HashMap<String, DuplicateScanRow> {
        rows.iter()
            .map(|row| (row.id.clone(), row.clone()))
            .collect()
    }

    #[test]
    fn scans_a_seeded_library_into_hash_and_doi_groups() {
        let (_temp, db) = open("duplicates-scan");
        // Two rows describing the same paper: same DOI, different bytes. The
        // unique DOI index means the shared DOI can only live in the CSL record.
        insert_source(&db, "src-doi-a", None, Some("10.5555/ABC"), false);
        insert_source(&db, "src-doi-b", None, Some("10.5555/ABC"), false);
        // A third row with a distinct DOI, and one the library no longer shows.
        insert_source(&db, "src-other", Some("10.1000/other"), None, false);
        insert_source(&db, "src-gone", Some("10.1000/gone"), None, true);

        insert_file(&db, "file-a", "src-doi-a", "original", "hash-a");
        insert_file(&db, "file-b", "src-doi-b", "original", "hash-b");

        let found = rows(&db);
        assert_eq!(found.len(), 3, "a soft-deleted source must not be scanned");

        let indexed = by_id(&found);
        let first = indexed.get("src-doi-a").expect("src-doi-a should scan");
        let second = indexed.get("src-doi-b").expect("src-doi-b should scan");
        assert_eq!(first.doi.as_deref(), Some("10.5555/ABC"));
        assert_eq!(second.doi.as_deref(), Some("10.5555/ABC"));
        assert_eq!(first.content_hash.as_deref(), Some("hash-a"));
        assert_eq!(second.content_hash.as_deref(), Some("hash-b"));
        assert_ne!(
            first.content_hash, second.content_hash,
            "a same-DOI group with differing hashes is what the renderer groups"
        );

        let other = indexed.get("src-other").expect("src-other should scan");
        assert_eq!(other.doi.as_deref(), Some("10.1000/other"));
        assert_eq!(other.content_hash, None);
        assert!(!indexed.contains_key("src-gone"));
    }

    #[test]
    fn prefers_the_original_file_and_falls_back_to_the_csl_doi() {
        let (_temp, db) = open("duplicates-preferred-file");
        insert_source(&db, "src-1", None, Some("10.5555/from-json"), false);
        insert_file(
            &db,
            "file-supplement",
            "src-1",
            "supplement",
            "hash-supplement",
        );
        insert_file(&db, "file-original", "src-1", "original", "hash-original");

        let found = rows(&db);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].doi.as_deref(), Some("10.5555/from-json"));
        assert_eq!(found[0].content_hash.as_deref(), Some("hash-original"));

        // The derived column is authoritative when both are present.
        db.with_connection(|connection| {
            connection.execute(
                "UPDATE sources SET doi = '10.5555/from-column' WHERE id = 'src-1'",
                [],
            )?;
            Ok(())
        })
        .expect("the DOI column should update");

        let updated = rows(&db);
        assert_eq!(updated[0].doi.as_deref(), Some("10.5555/from-column"));
    }

    #[test]
    fn a_metadata_only_library_scans_with_nulls_not_errors() {
        let (_temp, db) = open("duplicates-empty");
        insert_source(&db, "src-1", None, None, false);

        let found = rows(&db);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].doi, None);
        assert_eq!(found[0].content_hash, None);
    }
}
