//! Duplicate detection, second-file linking, and source merge.
//!
//! The import flow refuses bytes whose SHA-256 already belongs to a source
//! (`docs/DATA-MODEL.md` section 2). Two imports can still describe the same
//! paper when their bytes differ but their DOI matches; this module detects
//! that case, links the second file onto the existing source, and merges two
//! source rows without leaving orphaned references behind.
//!
//! Everything below the command layer works on one transaction: a merge either
//! remaps every row that points at the absorbed source and soft-deletes it, or
//! writes nothing at all.

use std::collections::{HashMap, HashSet};

use rusqlite::{named_params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::Value;
use thiserror::Error;
use uuid::Uuid;

use super::sources::SourceMetadataRow;
use super::DbError;

/// Inputs to a duplicate check. `content_hash` is the streamed SHA-256 of a
/// candidate file; `doi` is the CSL DOI from its metadata. `cite_key` is an
/// optional tie-break when several live sources share one DOI.
#[derive(Debug, Clone, Default)]
pub struct DuplicateCandidate<'a> {
    pub content_hash: Option<&'a str>,
    pub doi: Option<&'a str>,
    pub cite_key: Option<&'a str>,
}

/// Why two candidates look like the same paper.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum DuplicateKind {
    /// Nothing matched.
    None,
    /// The bytes are already stored for a source.
    SameHash,
    /// A different file describes a source that already carries this DOI.
    SameDoi,
}

/// Result of a duplicate check, mirrored by `duplicateStatusSchema` in
/// `src/services/contracts.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicateStatus {
    pub kind: DuplicateKind,
    pub existing_source_id: Option<String>,
}

/// What [`link_second_file`] did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LinkOutcome {
    /// A new `source_files` row was inserted.
    Linked { file_id: String },
    /// The same bytes are already linked to this source; nothing was written.
    AlreadyLinked { file_id: String },
}

/// Failures from a duplicate, link, or merge write. Validation carries the
/// failing field so the command can attach it to `CommandError.details`.
#[derive(Debug, Error)]
pub enum MergeError {
    #[error("{message}")]
    Validation { field: String, message: String },
    #[error("no live source with id {0}")]
    NotFound(String),
    #[error(transparent)]
    Db(#[from] DbError),
}

impl From<rusqlite::Error> for MergeError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Db(DbError::from(error))
    }
}

fn invalid(field: impl Into<String>, message: impl Into<String>) -> MergeError {
    MergeError::Validation {
        field: field.into(),
        message: message.into(),
    }
}

fn non_empty(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|text| !text.is_empty())
}

fn now(connection: &Connection) -> Result<String, DbError> {
    let timestamp: String =
        connection.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |row| {
            row.get(0)
        })?;
    Ok(timestamp)
}

/// Finds the live source with this hash, if any.
///
/// Soft-deleted rows are ignored here: the dialog never offers a paper the
/// library no longer shows. The import path keeps its own check (which includes
/// deleted rows) because `ux_source_files_hash` still owns those bytes.
fn find_live_source_by_hash(
    connection: &Connection,
    content_hash: &str,
) -> Result<Option<String>, DbError> {
    let source_id = connection
        .query_row(
            "SELECT id FROM sources
              WHERE content_hash = :content_hash AND deleted_at IS NULL
              ORDER BY added_at LIMIT 1",
            named_params! { ":content_hash": content_hash },
            |row| row.get(0),
        )
        .optional()?;
    Ok(source_id)
}

/// Finds the live source carrying `doi`.
///
/// The derived `doi` column is authoritative when set; older or hand-written
/// rows fall back to the CSL record through SQLite's JSON1 extract. A matching
/// `cite_key` sorts first, then the oldest row wins.
fn find_live_source_by_doi(
    connection: &Connection,
    doi: &str,
    cite_key: Option<&str>,
) -> Result<Option<String>, DbError> {
    let source_id = connection
        .query_row(
            "SELECT id FROM sources
              WHERE deleted_at IS NULL
                AND lower(COALESCE(doi, json_extract(csl_json, '$.DOI'))) = lower(:doi)
              ORDER BY CASE WHEN cite_key = :cite_key THEN 0 ELSE 1 END, added_at
              LIMIT 1",
            named_params! { ":doi": doi, ":cite_key": cite_key },
            |row| row.get(0),
        )
        .optional()?;
    Ok(source_id)
}

/// Reports whether a candidate already exists, by hash first and DOI second.
pub fn duplicate_status(
    connection: &Connection,
    candidate: &DuplicateCandidate<'_>,
) -> Result<DuplicateStatus, MergeError> {
    if let Some(content_hash) = non_empty(candidate.content_hash) {
        if let Some(source_id) = find_live_source_by_hash(connection, content_hash)? {
            return Ok(DuplicateStatus {
                kind: DuplicateKind::SameHash,
                existing_source_id: Some(source_id),
            });
        }
    }

    if let Some(doi) = non_empty(candidate.doi) {
        if let Some(source_id) = find_live_source_by_doi(connection, doi, candidate.cite_key)? {
            return Ok(DuplicateStatus {
                kind: DuplicateKind::SameDoi,
                existing_source_id: Some(source_id),
            });
        }
    }

    Ok(DuplicateStatus {
        kind: DuplicateKind::None,
        existing_source_id: None,
    })
}

/// Looks up the stored file with this SHA-256, returning `(file id, source id)`.
pub fn find_source_file_by_hash(
    connection: &Connection,
    sha256: &str,
) -> Result<Option<(String, String)>, DbError> {
    let found = connection
        .query_row(
            "SELECT id, source_id FROM source_files WHERE sha256 = :sha256",
            named_params! { ":sha256": sha256 },
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()?;
    Ok(found)
}

/// Picks the next free `source_files.role` for a linked file.
///
/// `source_files` is unique on `(source_id, role)`, so a second file needs a
/// role the keeper does not use yet. The original keeps the `original` slot.
fn next_free_role(used: &HashSet<String>) -> Result<&'static str, MergeError> {
    for role in ["original", "supplement", "ocr", "converted"] {
        if !used.contains(role) {
            return Ok(role);
        }
    }
    Err(invalid(
        "file",
        "A paper already holds its original and three derived files; no file slot is free.",
    ))
}

fn roles_of(connection: &Connection, source_id: &str) -> Result<HashSet<String>, DbError> {
    let mut statement =
        connection.prepare("SELECT role FROM source_files WHERE source_id = :id")?;
    let roles = statement
        .query_map(named_params! { ":id": source_id }, |row| row.get(0))?
        .collect::<Result<HashSet<String>, _>>()?;
    Ok(roles)
}

/// Links another file to an existing source without creating a second source.
///
/// Used for the same-DOI/different-hash case: the file is copied under
/// `sources/<id>/` by the command, and this row records it as the paper's
/// supplement. Re-linking the same bytes is a no-op.
pub fn link_second_file(
    connection: &Connection,
    source_id: &str,
    rel_path: &str,
    sha256: &str,
    bytes: i64,
) -> Result<LinkOutcome, MergeError> {
    if rel_path.trim().is_empty() {
        return Err(invalid("relPath", "A stored file path is required."));
    }
    if bytes <= 0 {
        return Err(invalid("bytes", "The linked file must not be empty."));
    }
    let sha256 = sha256.trim();
    if sha256.is_empty() {
        return Err(invalid("sha256", "A file hash is required."));
    }

    let transaction = connection.unchecked_transaction()?;

    let live: Option<String> = transaction
        .query_row(
            "SELECT id FROM sources WHERE id = :id AND deleted_at IS NULL",
            named_params! { ":id": source_id },
            |row| row.get(0),
        )
        .optional()?;
    if live.is_none() {
        return Err(MergeError::NotFound(source_id.to_string()));
    }

    if let Some((file_id, owner)) = find_source_file_by_hash(&transaction, sha256)? {
        if owner == source_id {
            transaction.commit()?;
            return Ok(LinkOutcome::AlreadyLinked { file_id });
        }
        return Err(invalid(
            "path",
            "These bytes already belong to another paper in the library.",
        ));
    }

    let used = roles_of(&transaction, source_id)?;
    let role = next_free_role(&used)?;
    let file_id = Uuid::now_v7().to_string();
    let imported_at = now(&transaction)?;

    transaction.execute(
        "INSERT INTO source_files (
             id, source_id, role, rel_path, sha256, bytes, mime, imported_at
         ) VALUES (
             :id, :source_id, :role, :rel_path, :sha256, :bytes,
             'application/pdf', :imported_at
         )",
        named_params! {
            ":id": file_id,
            ":source_id": source_id,
            ":role": role,
            ":rel_path": rel_path,
            ":sha256": sha256,
            ":bytes": bytes,
            ":imported_at": imported_at,
        },
    )?;

    bump_source(&transaction, source_id)?;
    transaction.commit()?;

    Ok(LinkOutcome::Linked { file_id })
}

fn bump_source(connection: &Connection, source_id: &str) -> Result<(), DbError> {
    let timestamp = now(connection)?;
    connection.execute(
        "UPDATE sources SET updated_at = :updated_at WHERE id = :id",
        named_params! { ":updated_at": timestamp, ":id": source_id },
    )?;
    Ok(())
}

/// One stored `sources` row, before conversion to the renderer shape.
struct StoredSource {
    id: String,
    csl_json: String,
    cite_key: String,
    title: String,
    authors: String,
    year: Option<i64>,
    container: Option<String>,
    doi: Option<String>,
    url: Option<String>,
    metadata_incomplete: i64,
    updated_at: String,
}

impl StoredSource {
    fn into_row(self) -> Result<SourceMetadataRow, MergeError> {
        let csl: Value = serde_json::from_str(&self.csl_json).map_err(|error| {
            MergeError::Db(DbError::Config(format!(
                "the stored CSL record could not be parsed: {error}"
            )))
        })?;

        Ok(SourceMetadataRow {
            id: self.id,
            csl,
            cite_key: self.cite_key,
            title: self.title,
            authors: self.authors,
            year: self.year,
            container: self.container,
            doi: self.doi,
            url: self.url,
            metadata_incomplete: self.metadata_incomplete != 0,
            updated_at: self.updated_at,
        })
    }
}

fn read_live_source(
    connection: &Connection,
    source_id: &str,
) -> Result<SourceMetadataRow, MergeError> {
    let stored = connection
        .query_row(
            "SELECT id, csl_json, cite_key, title, authors_text, year, container, doi, url,
                    metadata_incomplete, updated_at
               FROM sources
              WHERE id = :id AND deleted_at IS NULL",
            named_params! { ":id": source_id },
            |row| {
                Ok(StoredSource {
                    id: row.get(0)?,
                    csl_json: row.get(1)?,
                    cite_key: row.get(2)?,
                    title: row.get(3)?,
                    authors: row.get(4)?,
                    year: row.get(5)?,
                    container: row.get(6)?,
                    doi: row.get(7)?,
                    url: row.get(8)?,
                    metadata_incomplete: row.get(9)?,
                    updated_at: row.get(10)?,
                })
            },
        )
        .optional()?;

    match stored {
        Some(stored) => stored.into_row(),
        None => Err(MergeError::NotFound(source_id.to_string())),
    }
}

/// One absorbed file that must exist under the keeper before its row moves.
///
/// `rel_path` is `sources/<source_id>/<relative>`; the destination is built
/// from the keeper's id so the read path, purge and backup resolve it after the
/// absorbed source is gone.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlannedFileMove {
    pub file_id: String,
    pub from_rel_path: String,
    pub to_rel_path: String,
}

/// The file-name part of a stored path, keeping any nested directories.
fn relative_under(rel_path: &str, source_id: &str) -> String {
    let prefix = format!("sources/{source_id}/");
    match rel_path.strip_prefix(&prefix) {
        Some(relative) => relative.to_string(),
        // A row already pointing elsewhere keeps its own name.
        None => rel_path
            .rsplit_once('/')
            .map(|(_, name)| name.to_string())
            .unwrap_or_else(|| rel_path.to_string()),
    }
}

fn stored_paths_of(connection: &Connection, source_id: &str) -> Result<HashSet<String>, DbError> {
    let mut statement =
        connection.prepare("SELECT rel_path FROM source_files WHERE source_id = :id")?;
    let paths = statement
        .query_map(named_params! { ":id": source_id }, |row| row.get(0))?
        .collect::<Result<HashSet<String>, _>>()?;
    Ok(paths)
}

/// Plans which `source_files` rows move from `absorb_id` to `keep_id`.
///
/// A file whose bytes another row already owns is dropped rather than moved,
/// matching [`dedupe_source_files`]. Every surviving row gets a path under the
/// keeper; a name already used there is prefixed with `merged-<sha prefix>`.
/// The command copies each file before [`merge_sources`] rewrites the rows, so a
/// crash leaves unused bytes under the keeper, never a row pointing at nothing.
pub fn plan_file_moves(
    connection: &Connection,
    keep_id: &str,
    absorb_id: &str,
) -> Result<Vec<PlannedFileMove>, MergeError> {
    if keep_id.trim().is_empty() || absorb_id.trim().is_empty() {
        return Err(invalid("sourceId", "Two source ids are required."));
    }
    if keep_id == absorb_id {
        return Ok(Vec::new());
    }

    read_live_source(connection, keep_id)?;
    read_live_source(connection, absorb_id)?;

    let mut statement = connection.prepare(
        "SELECT id, rel_path, sha256 FROM source_files
          WHERE source_id = :id
          ORDER BY imported_at, id",
    )?;
    let files = statement
        .query_map(named_params! { ":id": absorb_id }, |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let mut taken = stored_paths_of(connection, keep_id)?;
    let mut moves = Vec::new();

    for (file_id, rel_path, sha256) in files {
        let duplicate: Option<String> = connection
            .query_row(
                "SELECT id FROM source_files WHERE sha256 = :sha256 AND id <> :id",
                named_params! { ":sha256": sha256, ":id": file_id },
                |row| row.get(0),
            )
            .optional()?;
        if duplicate.is_some() {
            continue;
        }

        let relative = relative_under(&rel_path, absorb_id);
        let mut candidate = format!("sources/{keep_id}/{relative}");
        let short: String = sha256.chars().take(16).collect();
        let mut suffix = 0u32;
        while taken.contains(&candidate) {
            suffix += 1;
            candidate = if suffix == 1 {
                format!("sources/{keep_id}/merged-{short}-{relative}")
            } else {
                format!("sources/{keep_id}/merged-{short}-{suffix}-{relative}")
            };
        }
        taken.insert(candidate.clone());
        moves.push(PlannedFileMove {
            file_id,
            from_rel_path: rel_path,
            to_rel_path: candidate,
        });
    }

    Ok(moves)
}

/// `source_files` rows of `absorb_id` moved onto `keep_id`.
///
/// The unique `(source_id, role)` constraint means the absorbed file may need a
/// new role. Bytes already stored anywhere are dropped (their unique `sha256`
/// row already owns them). Every surviving row takes the destination path from
/// `moves`, which the caller copied into place first.
fn dedupe_source_files(
    transaction: &Connection,
    keep_id: &str,
    absorb_id: &str,
    moves: &[PlannedFileMove],
) -> Result<(), MergeError> {
    let destinations: HashMap<&str, &str> = moves
        .iter()
        .map(|planned| (planned.file_id.as_str(), planned.to_rel_path.as_str()))
        .collect();

    let mut statement =
        transaction.prepare("SELECT id, sha256 FROM source_files WHERE source_id = :id")?;
    let files = statement
        .query_map(named_params! { ":id": absorb_id }, |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let mut used = roles_of(transaction, keep_id)?;

    for (file_id, sha256) in files {
        let duplicate: Option<String> = transaction
            .query_row(
                "SELECT id FROM source_files WHERE sha256 = :sha256 AND id <> :id",
                named_params! { ":sha256": sha256, ":id": file_id },
                |row| row.get(0),
            )
            .optional()?;
        if duplicate.is_some() {
            transaction.execute(
                "DELETE FROM source_files WHERE id = :id",
                named_params! { ":id": file_id },
            )?;
            continue;
        }

        let Some(to_rel_path) = destinations.get(file_id.as_str()) else {
            return Err(invalid(
                "file",
                "A merged file has no planned path under the kept paper.",
            ));
        };

        let role = next_free_role(&used)?;
        transaction.execute(
            "UPDATE source_files
                SET source_id = :keep_id, role = :role, rel_path = :rel_path
              WHERE id = :id",
            named_params! {
                ":keep_id": keep_id,
                ":role": role,
                ":rel_path": to_rel_path,
                ":id": file_id,
            },
        )?;
        used.insert(role.to_string());
    }

    Ok(())
}

/// Remaps every row that references the absorbed source and soft-deletes it.
///
/// One transaction: annotations, anchors, note refs, board nodes, briefs,
/// sections, notes, and jobs move to the keeper; duplicate membership and
/// brief-cache rows are dropped rather than violating a unique index.
/// `board_edges` join `board_nodes` by node id, so they need no remap.
///
/// `moves` is [`plan_file_moves`]'s result: the caller has already copied each
/// file to its keeper path, so the row rewrite cannot leave a live row pointing
/// into a directory that purge deletes. A surviving file with no planned move
/// is refused rather than recorded with the absorbed source's path.
///
/// `keep_id == absorb_id` is an idempotent no-op, used when an imported file is
/// already the paper's original.
pub fn merge_sources(
    connection: &Connection,
    keep_id: &str,
    absorb_id: &str,
    moves: &[PlannedFileMove],
) -> Result<SourceMetadataRow, MergeError> {
    if keep_id.trim().is_empty() || absorb_id.trim().is_empty() {
        return Err(invalid("sourceId", "Two source ids are required."));
    }

    let transaction = connection.unchecked_transaction()?;

    if keep_id == absorb_id {
        let row = read_live_source(&transaction, keep_id)?;
        transaction.commit()?;
        return Ok(row);
    }

    // Reading both rows first rejects a missing or already-merged source before
    // the first update runs.
    read_live_source(&transaction, keep_id)?;
    read_live_source(&transaction, absorb_id)?;

    for table in [
        "annotations",
        "anchors",
        "note_refs",
        "notes",
        "sections",
        "jobs",
    ] {
        transaction.execute(
            &format!("UPDATE {table} SET source_id = :keep_id WHERE source_id = :absorb_id"),
            named_params! { ":keep_id": keep_id, ":absorb_id": absorb_id },
        )?;
    }

    // Paper nodes only: note/text/group nodes carry no source id.
    transaction.execute(
        "UPDATE board_nodes
            SET source_id = :keep_id
          WHERE source_id = :absorb_id AND kind = 'paper'",
        named_params! { ":keep_id": keep_id, ":absorb_id": absorb_id },
    )?;

    // Briefs are a cache keyed by `(source_id, content_hash, prompt_version,
    // model)`; a duplicate cache entry would violate `ux_briefs_cache`.
    transaction.execute(
        "UPDATE OR IGNORE briefs SET source_id = :keep_id WHERE source_id = :absorb_id",
        named_params! { ":keep_id": keep_id, ":absorb_id": absorb_id },
    )?;
    transaction.execute(
        "DELETE FROM briefs WHERE source_id = :absorb_id",
        named_params! { ":absorb_id": absorb_id },
    )?;

    dedupe_source_files(&transaction, keep_id, absorb_id, moves)?;

    let timestamp = now(&transaction)?;
    transaction.execute(
        "UPDATE sources
            SET deleted_at = :timestamp, updated_at = :timestamp
          WHERE id = :absorb_id",
        named_params! { ":timestamp": timestamp, ":absorb_id": absorb_id },
    )?;

    // A merged-away source must stop appearing in search results.
    transaction.execute(
        "DELETE FROM source_fts WHERE source_id = :absorb_id",
        named_params! { ":absorb_id": absorb_id },
    )?;

    bump_source(&transaction, keep_id)?;

    let row = read_live_source(&transaction, keep_id)?;
    transaction.commit()?;
    Ok(row)
}

/// A live file row whose stored path does not live under its own source.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MismatchedFileRow {
    pub id: String,
    pub source_id: String,
    pub rel_path: String,
    pub sha256: String,
}

/// Live file rows left pointing into another source's directory.
///
/// Merges before the keeper rewrite left a survivor's `rel_path` as
/// `sources/<absorbed>/...`; the repair copies those bytes under the owner and
/// rewrites the row, and purge refuses to delete a file such a row still names.
pub fn mismatched_file_paths(
    connection: &Connection,
) -> Result<Vec<MismatchedFileRow>, DbError> {
    let mut statement = connection.prepare(
        "SELECT f.id, f.source_id, f.rel_path, f.sha256
           FROM source_files f
           JOIN sources s ON s.id = f.source_id
          WHERE s.deleted_at IS NULL
            AND substr(f.rel_path, 1, length('sources/' || f.source_id || '/'))
                <> 'sources/' || f.source_id || '/'
          ORDER BY f.imported_at, f.id",
    )?;
    let rows = statement
        .query_map([], |row| {
            Ok(MismatchedFileRow {
                id: row.get(0)?,
                source_id: row.get(1)?,
                rel_path: row.get(2)?,
                sha256: row.get(3)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

/// Whether a source already has a file row at `rel_path`.
pub fn file_path_taken(
    connection: &Connection,
    source_id: &str,
    rel_path: &str,
) -> Result<bool, DbError> {
    let count: i64 = connection.query_row(
        "SELECT COUNT(*) FROM source_files
          WHERE source_id = :source_id AND rel_path = :rel_path",
        named_params! { ":source_id": source_id, ":rel_path": rel_path },
        |row| row.get(0),
    )?;
    Ok(count > 0)
}

/// Rewrites one file row's stored path after its bytes moved under the owner.
pub fn set_file_rel_path(
    connection: &Connection,
    file_id: &str,
    rel_path: &str,
) -> Result<(), DbError> {
    connection.execute(
        "UPDATE source_files SET rel_path = :rel_path WHERE id = :id",
        named_params! { ":rel_path": rel_path, ":id": file_id },
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{Db, DB_FILE_NAME};
    use crate::testing::TempDir;
    use rusqlite::params;
    use serde_json::json;

    fn open(prefix: &str) -> (TempDir, Db) {
        let temp = TempDir::new(prefix);
        let db = Db::open(temp.join(DB_FILE_NAME)).expect("the database should open");
        (temp, db)
    }

    fn insert_source(db: &Db, id: &str, content_hash: Option<&str>, doi: Option<&str>) {
        let mut csl = json!({
            "id": id,
            "type": "article-journal",
            "title": format!("Paper {id}"),
        });
        if let Some(doi) = doi {
            csl["DOI"] = json!(doi);
        }
        let csl_json = csl.to_string();
        db.with_connection(|connection| {
            connection.execute(
                "INSERT INTO sources (id, csl_json, cite_key, title, content_hash)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![
                    id,
                    csl_json,
                    format!("key-{id}"),
                    format!("Paper {id}"),
                    content_hash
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

    fn status(db: &Db, candidate: &DuplicateCandidate<'_>) -> DuplicateStatus {
        db.with_connection(|connection| Ok(duplicate_status(connection, candidate)))
            .expect("the connection should be available")
            .expect("the duplicate check should succeed")
    }

    fn count(db: &Db, sql: &str) -> i64 {
        db.with_connection(|connection| {
            Ok(connection.query_row(sql, [], |row| row.get::<_, i64>(0))?)
        })
        .expect("the count should be readable")
    }

    #[test]
    fn detects_same_hash_and_ignores_soft_deleted_rows() {
        let (_temp, db) = open("merge-hash");
        insert_source(&db, "src-1", Some("hash-a"), None);

        let found = status(
            &db,
            &DuplicateCandidate {
                content_hash: Some("hash-a"),
                ..DuplicateCandidate::default()
            },
        );
        assert_eq!(found.kind, DuplicateKind::SameHash);
        assert_eq!(found.existing_source_id.as_deref(), Some("src-1"));

        db.with_connection(|connection| {
            connection.execute(
                "UPDATE sources SET deleted_at = '2026-11-21T10:00:00.000Z' WHERE id = ?1",
                params!["src-1"],
            )?;
            Ok(())
        })
        .expect("the soft delete should succeed");

        let gone = status(
            &db,
            &DuplicateCandidate {
                content_hash: Some("hash-a"),
                ..DuplicateCandidate::default()
            },
        );
        assert_eq!(gone.kind, DuplicateKind::None);
        assert_eq!(gone.existing_source_id, None);
    }

    #[test]
    fn detects_same_doi_from_the_json_record_and_the_derived_column() {
        let (_temp, db) = open("merge-doi");
        // No derived `doi` value: the JSON1 extract still finds the CSL DOI.
        insert_source(&db, "src-json", None, Some("10.5555/ABC.123"));

        let from_json = status(
            &db,
            &DuplicateCandidate {
                doi: Some("10.5555/abc.123"),
                ..DuplicateCandidate::default()
            },
        );
        assert_eq!(from_json.kind, DuplicateKind::SameDoi);
        assert_eq!(from_json.existing_source_id.as_deref(), Some("src-json"));

        // A derived column wins over a stale JSON record.
        insert_source(&db, "src-column", None, Some("10.5555/old"));
        db.with_connection(|connection| {
            connection.execute(
                "UPDATE sources SET doi = '10.5555/NEW.9' WHERE id = 'src-column'",
                [],
            )?;
            Ok(())
        })
        .expect("the column update should succeed");

        let from_column = status(
            &db,
            &DuplicateCandidate {
                doi: Some("10.5555/new.9"),
                ..DuplicateCandidate::default()
            },
        );
        assert_eq!(from_column.kind, DuplicateKind::SameDoi);
        assert_eq!(
            from_column.existing_source_id.as_deref(),
            Some("src-column")
        );
    }

    #[test]
    fn prefers_the_hash_and_uses_the_cite_key_to_break_doi_ties() {
        let (_temp, db) = open("merge-precedence");
        insert_source(&db, "src-hash", Some("same-bytes"), Some("10.1/shared"));
        insert_source(&db, "src-doi", None, Some("10.1/shared"));

        let by_hash = status(
            &db,
            &DuplicateCandidate {
                content_hash: Some("same-bytes"),
                doi: Some("10.1/shared"),
                cite_key: Some("key-src-doi"),
            },
        );
        assert_eq!(by_hash.kind, DuplicateKind::SameHash);
        assert_eq!(by_hash.existing_source_id.as_deref(), Some("src-hash"));

        db.with_connection(|connection| {
            connection.execute(
                "UPDATE sources SET cite_key = 'picked-key' WHERE id = 'src-doi'",
                [],
            )?;
            Ok(())
        })
        .expect("the cite key update should succeed");

        let by_key = status(
            &db,
            &DuplicateCandidate {
                doi: Some("10.1/shared"),
                cite_key: Some("picked-key"),
                ..DuplicateCandidate::default()
            },
        );
        assert_eq!(by_key.kind, DuplicateKind::SameDoi);
        assert_eq!(by_key.existing_source_id.as_deref(), Some("src-doi"));

        let empty = status(&db, &DuplicateCandidate::default());
        assert_eq!(empty.kind, DuplicateKind::None);
        assert_eq!(empty.existing_source_id, None);
    }

    #[test]
    fn links_a_second_file_as_a_supplement_and_repeats_as_a_no_op() {
        let (_temp, db) = open("merge-link");
        insert_source(&db, "src-1", Some("hash-a"), Some("10.1/x"));
        insert_file(&db, "file-original", "src-1", "original", "hash-a");

        let linked = db
            .with_connection(|connection| {
                Ok(link_second_file(
                    connection,
                    "src-1",
                    "sources/src-1/linked.pdf",
                    "hash-b",
                    20,
                ))
            })
            .expect("the connection should be available")
            .expect("the link should succeed");
        let file_id = match linked {
            LinkOutcome::Linked { file_id } => file_id,
            other => panic!("expected a new link, got {other:?}"),
        };
        assert_eq!(count(&db, "SELECT COUNT(*) FROM source_files"), 2);
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM source_files WHERE id = 'file-original' AND role = 'original'"
            ),
            1
        );
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM source_files
                  WHERE source_id = 'src-1' AND role = 'supplement' AND sha256 = 'hash-b'"
            ),
            1
        );

        let again = db
            .with_connection(|connection| {
                Ok(link_second_file(
                    connection,
                    "src-1",
                    "sources/src-1/linked.pdf",
                    "hash-b",
                    20,
                ))
            })
            .expect("the connection should be available")
            .expect("re-linking the same bytes must succeed");
        assert_eq!(again, LinkOutcome::AlreadyLinked { file_id });
        assert_eq!(count(&db, "SELECT COUNT(*) FROM source_files"), 2);
    }

    #[test]
    fn link_rejects_unknown_sources_foreign_bytes_and_empty_files() {
        let (_temp, db) = open("merge-link-invalid");
        insert_source(&db, "src-1", Some("hash-a"), None);
        insert_source(&db, "src-2", Some("hash-b"), None);
        insert_file(&db, "file-1", "src-1", "original", "hash-a");
        insert_file(&db, "file-2", "src-2", "original", "hash-b");

        let missing = db
            .with_connection(|connection| {
                Ok(link_second_file(
                    connection, "missing", "x.pdf", "hash-c", 1,
                ))
            })
            .expect("the connection should be available")
            .expect_err("an unknown source must fail");
        assert!(matches!(missing, MergeError::NotFound(ref id) if id == "missing"));

        let foreign = db
            .with_connection(|connection| {
                Ok(link_second_file(connection, "src-1", "x.pdf", "hash-b", 1))
            })
            .expect("the connection should be available")
            .expect_err("bytes owned by another source must fail");
        assert!(matches!(
            foreign,
            MergeError::Validation { ref field, .. } if field == "path"
        ));

        let empty = db
            .with_connection(|connection| {
                Ok(link_second_file(connection, "src-1", "x.pdf", "hash-c", 0))
            })
            .expect("the connection should be available")
            .expect_err("an empty file must fail");
        assert!(matches!(
            empty,
            MergeError::Validation { ref field, .. } if field == "bytes"
        ));

        assert_eq!(count(&db, "SELECT COUNT(*) FROM source_files"), 2);
    }

    fn seed_referencing_rows(db: &Db, keep_id: &str, absorb_id: &str) {
        db.with_connection(|connection| {
            connection.execute(
                "INSERT INTO anchors (id, source_id, owner_kind, owner_id, quote, method)
                 VALUES ('anchor-absorb', :absorb, 'annotation', 'ann-absorb', 'quote', 'exact')",
                named_params! { ":absorb": absorb_id },
            )?;
            connection.execute(
                "INSERT INTO annotations (id, source_id, anchor_id, kind, page, rects_json)
                 VALUES ('ann-absorb', :absorb, 'anchor-absorb', 'highlight', 1, '[]')",
                named_params! { ":absorb": absorb_id },
            )?;
            connection.execute(
                "INSERT INTO annotations (id, source_id, kind, page, rects_json)
                 VALUES ('ann-keep', :keep, 'highlight', 2, '[]')",
                named_params! { ":keep": keep_id },
            )?;
            connection.execute(
                "INSERT INTO sections (id, source_id, title, ord, char_start, char_end)
                 VALUES ('section-absorb', :absorb, 'Methods', 0, 0, 10)",
                named_params! { ":absorb": absorb_id },
            )?;
            connection.execute(
                "INSERT INTO notes (id, title, body_md, source_id)
                 VALUES ('note-absorb', 'Note', 'body', :absorb)",
                named_params! { ":absorb": absorb_id },
            )?;
            connection.execute(
                "INSERT INTO notes (id, title, body_md, source_id)
                 VALUES ('note-keep', 'Note 2', 'body', :keep)",
                named_params! { ":keep": keep_id },
            )?;
            connection.execute(
                "INSERT INTO note_refs (id, note_id, source_id, cite_key)
                 VALUES ('ref-absorb', 'note-absorb', :absorb, 'key-absorb')",
                named_params! { ":absorb": absorb_id },
            )?;
            connection.execute(
                "INSERT INTO board_nodes (id, kind, source_id, note_id, x, y)
                 VALUES ('node-absorb', 'paper', :absorb, NULL, 0, 0),
                        ('node-note', 'note', NULL, 'note-absorb', 0, 0)",
                named_params! { ":absorb": absorb_id },
            )?;
            connection.execute(
                "INSERT INTO jobs (id, kind, source_id)
                 VALUES ('job-absorb', 'ingest.extract', :absorb)",
                named_params! { ":absorb": absorb_id },
            )?;
            connection.execute(
                "INSERT INTO briefs (id, source_id, content_hash, prompt_version, model, file_path)
                 VALUES ('brief-keep', :keep, 'hash-a', 'brief@1', 'mock', 'sources/a/brief.json'),
                        ('brief-dup', :absorb, 'hash-a', 'brief@1', 'mock', 'sources/b/brief.json'),
                        ('brief-absorb', :absorb, 'hash-b', 'brief@1', 'mock', 'sources/b/brief.json')",
                named_params! { ":keep": keep_id, ":absorb": absorb_id },
            )?;
            Ok(())
        })
        .expect("the referencing rows should insert");
    }

    #[test]
    fn merge_remaps_every_referencing_table_with_no_orphans() {
        let (_temp, db) = open("merge-remap");
        insert_source(&db, "src-keep", Some("hash-a"), Some("10.1/x"));
        insert_source(&db, "src-absorb", Some("hash-b"), Some("10.1/x"));
        insert_file(&db, "file-keep", "src-keep", "original", "hash-a");
        insert_file(&db, "file-absorb", "src-absorb", "original", "hash-b");
        seed_referencing_rows(&db, "src-keep", "src-absorb");

        let moves = db
            .with_connection(|connection| Ok(plan_file_moves(connection, "src-keep", "src-absorb")))
            .expect("the connection should be available")
            .expect("the plan should succeed");
        assert_eq!(moves.len(), 1, "one unique file survives the merge");
        assert_eq!(moves[0].from_rel_path, "sources/src-absorb/original.pdf");
        assert!(
            moves[0].to_rel_path.starts_with("sources/src-keep/"),
            "the move must land under the keeper: {}",
            moves[0].to_rel_path
        );

        let merged = db
            .with_connection(|connection| {
                Ok(merge_sources(
                    connection,
                    "src-keep",
                    "src-absorb",
                    &moves,
                ))
            })
            .expect("the connection should be available")
            .expect("the merge should succeed");

        assert_eq!(merged.id, "src-keep");
        assert_eq!(merged.title, "Paper src-keep");

        // Every table that carries a source id is swept for the absorbed id.
        for table in [
            "annotations",
            "anchors",
            "note_refs",
            "notes",
            "sections",
            "jobs",
            "briefs",
            "board_nodes",
            "source_files",
        ] {
            let orphans = count(
                &db,
                &format!("SELECT COUNT(*) FROM {table} WHERE source_id = 'src-absorb'"),
            );
            assert_eq!(orphans, 0, "{table} still references the absorbed source");
        }

        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM annotations WHERE source_id = 'src-keep'"
            ),
            2
        );
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM anchors WHERE source_id = 'src-keep' AND id = 'anchor-absorb'"
            ),
            1
        );
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM note_refs WHERE source_id = 'src-keep'"
            ),
            1
        );
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM notes WHERE source_id = 'src-keep'"
            ),
            2
        );
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM sections WHERE source_id = 'src-keep' AND id = 'section-absorb'"
            ),
            1
        );
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM jobs WHERE source_id = 'src-keep'"
            ),
            1
        );
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM board_nodes WHERE source_id = 'src-keep' AND id = 'node-absorb'"
            ),
            1
        );

        // The duplicate brief cache key is dropped; the distinct one moves.
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM briefs WHERE source_id = 'src-keep'"
            ),
            2
        );

        // Both PDFs now belong to the keeper: original plus supplement.
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM source_files WHERE source_id = 'src-keep'"
            ),
            2
        );
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM source_files
                  WHERE source_id = 'src-keep' AND role = 'supplement' AND sha256 = 'hash-b'
                    AND rel_path = 'sources/src-keep/original.pdf'"
            ),
            0,
            "the absorbed file must not keep the keeper's original name"
        );
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM source_files
                  WHERE source_id = 'src-keep' AND role = 'supplement' AND sha256 = 'hash-b'
                    AND rel_path LIKE 'sources/src-keep/merged-%'"
            ),
            1,
            "every moved file lives under the keeper"
        );

        // The absorbed row is soft-deleted and gone from search.
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM sources
                  WHERE id = 'src-absorb' AND deleted_at IS NOT NULL"
            ),
            1
        );
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM source_fts WHERE source_id = 'src-absorb'"
            ),
            0
        );
    }

    #[test]
    fn merge_of_the_same_id_is_an_idempotent_no_op() {
        let (_temp, db) = open("merge-self");
        insert_source(&db, "src-1", Some("hash-a"), Some("10.1/x"));
        insert_file(&db, "file-1", "src-1", "original", "hash-a");

        let row = db
            .with_connection(|connection| Ok(merge_sources(connection, "src-1", "src-1", &[])))
            .expect("the connection should be available")
            .expect("a self-merge should succeed");

        assert_eq!(row.id, "src-1");
        assert_eq!(count(&db, "SELECT COUNT(*) FROM sources"), 1);
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM sources WHERE deleted_at IS NOT NULL"
            ),
            0
        );
        assert_eq!(count(&db, "SELECT COUNT(*) FROM source_files"), 1);
    }

    #[test]
    fn merge_rejects_a_missing_source_and_writes_nothing() {
        let (_temp, db) = open("merge-missing");
        insert_source(&db, "src-keep", Some("hash-a"), None);

        let error = db
            .with_connection(|connection| Ok(merge_sources(connection, "src-keep", "missing", &[])))
            .expect("the connection should be available")
            .expect_err("a missing source must fail");
        assert!(matches!(error, MergeError::NotFound(ref id) if id == "missing"));

        assert_eq!(count(&db, "SELECT COUNT(*) FROM sources"), 1);
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM sources WHERE id = 'src-keep' AND deleted_at IS NULL"
            ),
            1
        );

        let blank = db
            .with_connection(|connection| Ok(merge_sources(connection, "", "src-keep", &[])))
            .expect("the connection should be available")
            .expect_err("blank ids must fail");
        assert!(matches!(
            blank,
            MergeError::Validation { ref field, .. } if field == "sourceId"
        ));
    }
}
