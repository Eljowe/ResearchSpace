//! Row access for `sources.tags_json`.
//!
//! Tags are a JSON array on the source row (`docs/DATA-MODEL.md` section 2), not
//! a join table: the target library is small and filtering uses `json_each`.
//! The rules live here and are mirrored by `src/features/library/tagModel.ts`
//! and `src/services/tags.ts`:
//!
//! - each tag is trimmed and empty entries are dropped;
//! - duplicates are removed case-insensitively, keeping the first spelling;
//! - one source carries at most `TAG_LIMIT` tags (also a DDL CHECK);
//! - one tag is at most `TAG_MAX_CHARS` characters. The cap applies to writes
//!   only: a library imported before it existed keeps its longer tags readable
//!   until the user edits that source's list.
//!
//! The whole write is one `UPDATE` inside a transaction, so a rejected list
//! leaves the previous tags exactly as they were.

use std::collections::HashSet;

use rusqlite::{named_params, Connection, OptionalExtension};
use serde::Serialize;
use thiserror::Error;

use super::DbError;

/// Hard cap on tags per source. Mirrors the `sources` CHECK constraint and
/// `TAG_LIMIT` in `src/services/contracts.ts`.
pub const TAG_LIMIT: usize = 50;

/// Hard cap on one tag's length, in Unicode scalar values. Mirrors
/// `TAG_MAX_CHARS` in `src/lib/tags.ts`. Reads do not apply it.
pub const TAG_MAX_CHARS: usize = 64;

/// One source row's tags after a write; mirrors `sourceTagsSchema` in
/// `src/services/contracts.ts`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceTagsRow {
    pub source_id: String,
    pub tags: Vec<String>,
    pub updated_at: String,
}

/// Failures from a tag write. `TooMany` carries the limit so the command can
/// attach `max` to `CommandError.details`.
#[derive(Debug, Error)]
pub enum TagError {
    #[error("a paper can carry at most {max} tags")]
    TooMany { max: usize },
    #[error("a tag can be at most {max} characters")]
    TooLong { max: usize },
    #[error("no source with id {0}")]
    NotFound(String),
    #[error(transparent)]
    Db(#[from] DbError),
}

impl From<rusqlite::Error> for TagError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Db(DbError::from(error))
    }
}

/// Trims each tag, drops empties, and removes case-insensitive duplicates.
///
/// The first spelling wins: `["ML", "ml"]` becomes `["ML"]`. Mirrors
/// `normalizeTags` in `src/features/library/tagModel.ts`.
pub fn normalize_tags(tags: &[String]) -> Vec<String> {
    let mut seen: HashSet<String> = HashSet::new();
    let mut normalized: Vec<String> = Vec::new();

    for tag in tags {
        let trimmed = tag.trim();
        if trimmed.is_empty() {
            continue;
        }
        if seen.insert(trimmed.to_lowercase()) {
            normalized.push(trimmed.to_string());
        }
    }

    normalized
}

/// Replaces the tags of one live source and returns the stored row.
///
/// The list is normalised first, so duplicate or blank input cannot fail the
/// write; only exceeding `TAG_LIMIT` or `TAG_MAX_CHARS` is rejected. The row is
/// read back inside the same transaction, so the caller sees exactly what was
/// persisted.
pub fn set_source_tags(
    connection: &Connection,
    source_id: &str,
    tags: &[String],
) -> Result<SourceTagsRow, TagError> {
    let normalized = normalize_tags(tags);
    if normalized
        .iter()
        .any(|tag| tag.chars().count() > TAG_MAX_CHARS)
    {
        return Err(TagError::TooLong { max: TAG_MAX_CHARS });
    }
    if normalized.len() > TAG_LIMIT {
        return Err(TagError::TooMany { max: TAG_LIMIT });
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
        return Err(TagError::NotFound(source_id.to_string()));
    }

    let tags_json = serde_json::to_string(&normalized).map_err(|error| {
        TagError::Db(DbError::Config(format!(
            "the tag list could not be serialised: {error}"
        )))
    })?;
    let timestamp: String =
        transaction.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |row| {
            row.get(0)
        })?;

    transaction.execute(
        "UPDATE sources
            SET tags_json = :tags_json,
                updated_at = :updated_at
          WHERE id = :id",
        named_params! {
            ":tags_json": tags_json,
            ":updated_at": timestamp,
            ":id": source_id,
        },
    )?;

    transaction.commit()?;

    Ok(SourceTagsRow {
        source_id: source_id.to_string(),
        tags: normalized,
        updated_at: timestamp,
    })
}

/// Reads one live source's tags without writing anything.
///
/// An unknown or soft-deleted id is [`TagError::NotFound`], exactly as the
/// setter reports it. The stored JSON is parsed here because the column is
/// authoritative; malformed JSON is a data fault, not a missing row.
pub fn get_source_tags(
    connection: &Connection,
    source_id: &str,
) -> Result<SourceTagsRow, TagError> {
    let stored: Option<(String, String)> = connection
        .query_row(
            "SELECT tags_json, updated_at FROM sources
              WHERE id = :id AND deleted_at IS NULL",
            named_params! { ":id": source_id },
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;

    let Some((tags_json, updated_at)) = stored else {
        return Err(TagError::NotFound(source_id.to_string()));
    };

    let tags = serde_json::from_str::<Vec<String>>(&tags_json).map_err(|error| {
        TagError::Db(DbError::Config(format!(
            "the stored tag list for {source_id} could not be parsed: {error}"
        )))
    })?;

    Ok(SourceTagsRow {
        source_id: source_id.to_string(),
        tags,
        updated_at,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{Db, DB_FILE_NAME};
    use crate::testing::TempDir;
    use rusqlite::params;

    fn open(prefix: &str) -> (TempDir, Db) {
        let temp = TempDir::new(prefix);
        let db = Db::open(temp.join(DB_FILE_NAME)).expect("the database should open");
        (temp, db)
    }

    fn insert_source(db: &Db, id: &str) {
        db.with_connection(|connection| {
            connection.execute(
                "INSERT INTO sources (id, csl_json, cite_key, title)
                 VALUES (?1, ?2, ?3, ?4)",
                params![id, r#"{"id":"src"}"#, format!("key-{id}"), "A paper"],
            )?;
            Ok(())
        })
        .expect("the source row should insert");
    }

    fn set(db: &Db, id: &str, tags: &[&str]) -> Result<SourceTagsRow, TagError> {
        let owned: Vec<String> = tags.iter().map(|tag| (*tag).to_string()).collect();
        db.with_connection(|connection| Ok(set_source_tags(connection, id, &owned)))
            .expect("the connection should be available")
    }

    fn get(db: &Db, id: &str) -> Result<SourceTagsRow, TagError> {
        db.with_connection(|connection| Ok(get_source_tags(connection, id)))
            .expect("the connection should be available")
    }

    fn stored(db: &Db, id: &str) -> String {
        db.with_connection(|connection| {
            Ok(connection.query_row(
                "SELECT tags_json FROM sources WHERE id = ?1",
                params![id],
                |row| row.get::<_, String>(0),
            )?)
        })
        .expect("the tags column should be readable")
    }

    #[test]
    fn normalizes_whitespace_and_case_insensitively_dedupes() {
        let (_temp, db) = open("tags-normalize");
        insert_source(&db, "src-1");

        let row = set(&db, "src-1", &[" ML ", "", "ml", "  ", "Deep Learning"]).expect("the write");

        assert_eq!(row.tags, vec!["ML", "Deep Learning"]);
        assert_eq!(row.source_id, "src-1");
        assert_eq!(
            serde_json::from_str::<Vec<String>>(&stored(&db, "src-1"))
                .expect("the stored column should be JSON"),
            vec!["ML", "Deep Learning"]
        );
    }

    #[test]
    fn keeps_the_first_spelling_of_a_duplicate() {
        let (_temp, db) = open("tags-spelling");
        insert_source(&db, "src-1");

        let row = set(
            &db,
            "src-1",
            &["Neuroscience", "neuroscience", "NEUROSCIENCE"],
        )
        .expect("ok");

        assert_eq!(row.tags, vec!["Neuroscience"]);
    }

    #[test]
    fn accepts_exactly_the_limit_and_rejects_one_more() {
        let (_temp, db) = open("tags-limit");
        insert_source(&db, "src-1");

        let at_limit: Vec<String> = (0..TAG_LIMIT).map(|index| format!("tag-{index}")).collect();
        let row = db
            .with_connection(|connection| Ok(set_source_tags(connection, "src-1", &at_limit)))
            .expect("the connection should be available")
            .expect("exactly the limit must be accepted");
        assert_eq!(row.tags.len(), TAG_LIMIT);

        let over_limit: Vec<String> = (0..=TAG_LIMIT)
            .map(|index| format!("tag-{index}"))
            .collect();
        let error = db
            .with_connection(|connection| Ok(set_source_tags(connection, "src-1", &over_limit)))
            .expect("the connection should be available")
            .expect_err("one tag over the limit must be rejected");
        assert!(matches!(error, TagError::TooMany { max } if max == TAG_LIMIT));

        // The rejected write left the previous list intact.
        let tags: Vec<String> =
            serde_json::from_str(&stored(&db, "src-1")).expect("stored tags should parse");
        assert_eq!(tags.len(), TAG_LIMIT);
    }

    #[test]
    fn accepts_a_tag_at_the_length_limit_and_rejects_one_character_more() {
        let (_temp, db) = open("tags-length");
        insert_source(&db, "src-1");

        let at_limit = "x".repeat(TAG_MAX_CHARS);
        let row = set(&db, "src-1", &[at_limit.as_str()]).expect("exactly the cap is accepted");
        assert_eq!(row.tags, vec![at_limit.clone()]);

        let over = "y".repeat(TAG_MAX_CHARS + 1);
        let error = set(&db, "src-1", &[over.as_str()])
            .expect_err("one character over the cap must be rejected");
        assert!(matches!(error, TagError::TooLong { max } if max == TAG_MAX_CHARS));

        let unchanged = get(&db, "src-1").expect("the previous list must survive");
        assert_eq!(unchanged.tags, vec![at_limit]);
    }

    #[test]
    fn reads_a_long_tag_written_before_the_cap() {
        let (_temp, db) = open("tags-old-long");
        insert_source(&db, "src-1");

        let old = "z".repeat(TAG_MAX_CHARS * 4);
        let tags_json = serde_json::json!([old.clone()]).to_string();
        db.with_connection(|connection| {
            connection.execute(
                "UPDATE sources SET tags_json = ?1 WHERE id = ?2",
                params![tags_json, "src-1"],
            )?;
            Ok(())
        })
        .expect("the pre-cap value should insert");

        let row = get(&db, "src-1").expect("a pre-cap tag must stay readable");
        assert_eq!(row.tags, vec![old]);
    }

    #[test]
    fn duplicate_input_does_not_trip_the_limit() {
        let (_temp, db) = open("tags-duplicate-limit");
        insert_source(&db, "src-1");

        let repeated: Vec<String> = (0..TAG_LIMIT * 2).map(|_| "same".to_string()).collect();
        let row = db
            .with_connection(|connection| Ok(set_source_tags(connection, "src-1", &repeated)))
            .expect("the connection should be available")
            .expect("duplicates collapse before the limit check");
        assert_eq!(row.tags, vec!["same".to_string()]);
    }

    #[test]
    fn clearing_writes_an_empty_array() {
        let (_temp, db) = open("tags-clear");
        insert_source(&db, "src-1");

        set(&db, "src-1", &["one", "two"]).expect("the first write");
        let cleared = set(&db, "src-1", &[]).expect("the clearing write");

        assert!(cleared.tags.is_empty());
        assert_eq!(stored(&db, "src-1"), "[]");
    }

    #[test]
    fn reports_a_missing_or_deleted_source() {
        let (_temp, db) = open("tags-missing");

        let error = set(&db, "missing", &["x"]).expect_err("a missing source must fail");
        assert!(matches!(error, TagError::NotFound(ref id) if id == "missing"));

        insert_source(&db, "src-1");
        db.with_connection(|connection| {
            connection.execute(
                "UPDATE sources SET deleted_at = '2026-11-21T10:00:00.000Z' WHERE id = ?1",
                params!["src-1"],
            )?;
            Ok(())
        })
        .expect("the soft delete should succeed");

        let error = set(&db, "src-1", &["x"]).expect_err("a deleted source must fail");
        assert!(matches!(error, TagError::NotFound(_)));
    }

    #[test]
    fn tags_filter_through_json_each_case_insensitively() {
        let (_temp, db) = open("tags-filter");
        insert_source(&db, "src-1");
        insert_source(&db, "src-2");
        set(&db, "src-1", &["Machine Learning", "review"]).expect("the first write");
        set(&db, "src-2", &["review"]).expect("the second write");

        let matched: Vec<String> = db
            .with_connection(|connection| {
                let mut statement = connection.prepare(
                    "SELECT id FROM sources
                      WHERE EXISTS (
                        SELECT 1 FROM json_each(tags_json)
                         WHERE value = :tag COLLATE NOCASE
                      )
                      ORDER BY id",
                )?;
                let ids = statement
                    .query_map(named_params! { ":tag": "machine learning" }, |row| {
                        row.get(0)
                    })?
                    .collect::<Result<Vec<String>, _>>()?;
                Ok(ids)
            })
            .expect("the filter query should run");

        assert_eq!(matched, vec!["src-1".to_string()]);
    }

    #[test]
    fn bumps_updated_at() {
        let (_temp, db) = open("tags-updated");
        insert_source(&db, "src-1");
        db.with_connection(|connection| {
            connection.execute(
                "UPDATE sources SET updated_at = '2000-01-01T00:00:00.000Z' WHERE id = ?1",
                params!["src-1"],
            )?;
            Ok(())
        })
        .expect("the timestamp should reset");

        let row = set(&db, "src-1", &["one"]).expect("the write");

        assert!(
            row.updated_at.as_str() > "2000-01-01T00:00:00.000Z",
            "the write must move updated_at forward: {}",
            row.updated_at
        );
        let after: String = db
            .with_connection(|connection| {
                Ok(connection.query_row(
                    "SELECT updated_at FROM sources WHERE id = ?1",
                    params!["src-1"],
                    |row| row.get(0),
                )?)
            })
            .expect("the row should be readable");
        assert_eq!(after, row.updated_at);
        assert!(!row.updated_at.is_empty());
    }

    #[test]
    fn reads_back_what_the_setter_wrote() {
        let (_temp, db) = open("tags-get");
        insert_source(&db, "src-1");

        let written = set(&db, "src-1", &[" ML ", "ml", "Deep Learning"]).expect("the write");
        let read = get(&db, "src-1").expect("the read");

        assert_eq!(read, written);
        assert_eq!(read.source_id, "src-1");
        assert_eq!(read.tags, vec!["ML", "Deep Learning"]);
        assert_eq!(read.updated_at, written.updated_at);
    }

    #[test]
    fn reports_a_missing_source_on_read() {
        let (_temp, db) = open("tags-get-missing");

        let error = get(&db, "missing").expect_err("a missing source must fail");
        assert!(matches!(error, TagError::NotFound(ref id) if id == "missing"));

        insert_source(&db, "src-1");
        db.with_connection(|connection| {
            connection.execute(
                "UPDATE sources SET deleted_at = '2026-11-21T10:00:00.000Z' WHERE id = ?1",
                params!["src-1"],
            )?;
            Ok(())
        })
        .expect("the soft delete should succeed");

        let error = get(&db, "src-1").expect_err("a deleted source must fail");
        assert!(matches!(error, TagError::NotFound(_)));
    }

    #[test]
    fn reports_an_empty_id_on_read() {
        let (_temp, db) = open("tags-get-empty");
        insert_source(&db, "src-1");

        let error = get(&db, "").expect_err("an empty id must fail");
        assert!(matches!(error, TagError::NotFound(ref id) if id.is_empty()));
    }
}
