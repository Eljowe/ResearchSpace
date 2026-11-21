//! Read models for the library list and its reading status.
//!
//! The list is served from the derived columns on `sources` (`docs/DATA-MODEL.md`
//! section 2), so sorting and filtering stay in SQLite and never load the
//! authoritative `csl_json` for every row. Tag and collection filters compose:
//! tags are matched through `json_each`, collections through `collection_items`.
//!
//! Reading status only ever moves forward. `source_reading_status_set` ranks
//! `unread < skimming < read` and ignores a request that would downgrade, which
//! mirrors `src/lib/readingStatus.ts` and UX section 14.

use rusqlite::{named_params, Connection, OptionalExtension};
use serde::Serialize;
use thiserror::Error;

use super::DbError;

/// The three reading states in UX section 14. `Serialize` yields their wire
/// names; the renderer parses the same set in `src/services/contracts.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ReadingStatus {
    Unread,
    Skimming,
    Read,
}

impl ReadingStatus {
    /// Parses the wire value; unknown strings are rejected by the command.
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "unread" => Some(Self::Unread),
            "skimming" => Some(Self::Skimming),
            "read" => Some(Self::Read),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unread => "unread",
            Self::Skimming => "skimming",
            Self::Read => "read",
        }
    }

    /// `unread < skimming < read`.
    pub fn rank(self) -> u8 {
        match self {
            Self::Unread => 0,
            Self::Skimming => 1,
            Self::Read => 2,
        }
    }
}

/// List sort key; the SQL column is chosen from this enum, never interpolated
/// from the request string.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SourceSort {
    Added,
    Year,
    Title,
}

impl SourceSort {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "added" => Some(Self::Added),
            "year" => Some(Self::Year),
            "title" => Some(Self::Title),
            _ => None,
        }
    }

    /// Newest first for dates, alphabetical for titles.
    pub fn default_order(self) -> SortOrder {
        match self {
            Self::Added | Self::Year => SortOrder::Desc,
            Self::Title => SortOrder::Asc,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SortOrder {
    Asc,
    Desc,
}

impl SortOrder {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "asc" => Some(Self::Asc),
            "desc" => Some(Self::Desc),
            _ => None,
        }
    }

    fn sql(self) -> &'static str {
        match self {
            Self::Asc => "ASC",
            Self::Desc => "DESC",
        }
    }
}

/// One row of the library list. Mirrors `sourceListRowSchema` in
/// `src/services/contracts.ts`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceListRow {
    pub id: String,
    pub title: String,
    /// `authors_text`: `family` joined by `; ` for display and search.
    pub authors: String,
    pub year: Option<i64>,
    pub container: Option<String>,
    pub reading_status: ReadingStatus,
    pub cite_key: String,
    pub tags: Vec<String>,
    pub metadata_incomplete: bool,
    pub added_at: String,
}

struct RawSourceListRow {
    id: String,
    title: String,
    authors: String,
    year: Option<i64>,
    container: Option<String>,
    reading_status: String,
    cite_key: String,
    tags_json: String,
    metadata_incomplete: i64,
    added_at: String,
}

fn raw_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<RawSourceListRow> {
    Ok(RawSourceListRow {
        id: row.get(0)?,
        title: row.get(1)?,
        authors: row.get(2)?,
        year: row.get(3)?,
        container: row.get(4)?,
        reading_status: row.get(5)?,
        cite_key: row.get(6)?,
        tags_json: row.get(7)?,
        metadata_incomplete: row.get(8)?,
        added_at: row.get(9)?,
    })
}

/// Live sources, filtered and sorted for the library table.
///
/// `reading_status`, `collection_id`, `tag`, and `project_id` are optional and
/// compose; a blank `tag` never matches anything, matching the case-insensitive
/// exact tag filter used by `db::tags`. `project_id` narrows the list to the
/// project's members through `project_sources`; an id no project owns matches
/// nothing, which the command treats as an empty list rather than an error.
pub fn list_sources(
    connection: &Connection,
    sort: SourceSort,
    order: SortOrder,
    reading_status: Option<ReadingStatus>,
    collection_id: Option<&str>,
    tag: Option<&str>,
    project_id: Option<&str>,
) -> Result<Vec<SourceListRow>, DbError> {
    let order_sql = order.sql();
    let order_clause = match sort {
        SourceSort::Added => format!("s.added_at {order_sql}, s.id ASC"),
        SourceSort::Year => {
            format!("(s.year IS NULL) ASC, s.year {order_sql}, s.id ASC")
        }
        SourceSort::Title => format!("s.title COLLATE NOCASE {order_sql}, s.id ASC"),
    };

    let sql = format!(
        "SELECT s.id, s.title, s.authors_text, s.year, s.container, s.reading_status,
                s.cite_key, s.tags_json, s.metadata_incomplete, s.added_at
           FROM sources s
          WHERE s.deleted_at IS NULL
            AND (:reading_status IS NULL OR s.reading_status = :reading_status)
            AND (
              :collection_id IS NULL OR EXISTS (
                SELECT 1 FROM collection_items ci
                 WHERE ci.collection_id = :collection_id AND ci.source_id = s.id
              )
            )
            AND (
              :tag IS NULL OR EXISTS (
                SELECT 1 FROM json_each(s.tags_json)
                 WHERE value = :tag COLLATE NOCASE
              )
            )
            AND (
              :project_id IS NULL OR EXISTS (
                SELECT 1 FROM project_sources ps
                 WHERE ps.project_id = :project_id AND ps.source_id = s.id
              )
            )
          ORDER BY {order_clause}"
    );

    let mut statement = connection.prepare(&sql)?;
    let rows = statement
        .query_map(
            named_params! {
                ":reading_status": reading_status.map(ReadingStatus::as_str),
                ":collection_id": collection_id,
                ":tag": tag,
                ":project_id": project_id,
            },
            raw_from_row,
        )?
        .collect::<Result<Vec<_>, _>>()?;

    rows.into_iter()
        .map(|raw| {
            let tags = serde_json::from_str::<Vec<String>>(&raw.tags_json).map_err(|error| {
                DbError::Config(format!(
                    "the stored tag list for {} could not be parsed: {error}",
                    raw.id
                ))
            })?;
            let reading_status = ReadingStatus::parse(&raw.reading_status).ok_or_else(|| {
                DbError::Config(format!(
                    "the stored reading status for {} is not recognised",
                    raw.id
                ))
            })?;

            Ok(SourceListRow {
                id: raw.id,
                title: raw.title,
                authors: raw.authors,
                year: raw.year,
                container: raw.container,
                reading_status,
                cite_key: raw.cite_key,
                tags,
                metadata_incomplete: raw.metadata_incomplete != 0,
                added_at: raw.added_at,
            })
        })
        .collect()
}

/// Failures from a reading-status write. A missing or deleted id is `NotFound`.
#[derive(Debug, Error)]
pub enum SourceStatusError {
    #[error("no source with id {0}")]
    NotFound(String),
    #[error(transparent)]
    Db(#[from] DbError),
}

impl From<rusqlite::Error> for SourceStatusError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Db(DbError::from(error))
    }
}

/// One source's reading status after a write; mirrors
/// `sourceReadingStatusSchema` in `src/services/contracts.ts`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceReadingStatusRow {
    pub source_id: String,
    pub reading_status: ReadingStatus,
    pub updated_at: String,
}

/// Sets the reading status, never downgrading.
///
/// A request ranked at or below the current status leaves the row untouched and
/// returns the stored status, so a late auto-upgrade can never undo a manual
/// `read`. Only a genuinely higher status writes `reading_status` and
/// `updated_at`.
pub fn set_reading_status(
    connection: &Connection,
    source_id: &str,
    requested: ReadingStatus,
) -> Result<SourceReadingStatusRow, SourceStatusError> {
    let transaction = connection.unchecked_transaction()?;

    let current: Option<(String, String)> = transaction
        .query_row(
            "SELECT reading_status, updated_at
               FROM sources
              WHERE id = :id AND deleted_at IS NULL",
            named_params! { ":id": source_id },
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()?;

    let Some((current_raw, mut updated_at)) = current else {
        return Err(SourceStatusError::NotFound(source_id.to_string()));
    };

    let current_status = ReadingStatus::parse(&current_raw).ok_or_else(|| {
        SourceStatusError::Db(DbError::Config(format!(
            "the stored reading status for {source_id} is not recognised"
        )))
    })?;

    let effective = if requested.rank() > current_status.rank() {
        let timestamp: String =
            transaction.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |row| {
                row.get(0)
            })?;
        transaction.execute(
            "UPDATE sources
                SET reading_status = :status,
                    updated_at = :updated_at
              WHERE id = :id",
            named_params! {
                ":status": requested.as_str(),
                ":updated_at": timestamp,
                ":id": source_id,
            },
        )?;
        updated_at = timestamp;
        requested
    } else {
        current_status
    };

    transaction.commit()?;

    Ok(SourceReadingStatusRow {
        source_id: source_id.to_string(),
        reading_status: effective,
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

    fn insert_source(
        db: &Db,
        id: &str,
        title: &str,
        year: Option<i64>,
        added_at: &str,
        status: &str,
        tags: &[&str],
    ) {
        let tags_json = serde_json::to_string(tags).expect("tags should serialise");
        db.with_connection(|connection| {
            connection.execute(
                "INSERT INTO sources (
                     id, csl_json, cite_key, title, authors_text, year, reading_status,
                     tags_json, added_at, updated_at
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)",
                params![
                    id,
                    r#"{"id":"x"}"#,
                    format!("key-{id}"),
                    title,
                    "Doe, Jane",
                    year,
                    status,
                    tags_json,
                    added_at,
                ],
            )?;
            Ok(())
        })
        .expect("the source row should insert");
    }

    fn list(
        db: &Db,
        sort: SourceSort,
        order: SortOrder,
        status: Option<ReadingStatus>,
        collection: Option<&str>,
        tag: Option<&str>,
    ) -> Vec<SourceListRow> {
        list_scoped(db, sort, order, status, collection, tag, None)
    }

    fn list_scoped(
        db: &Db,
        sort: SourceSort,
        order: SortOrder,
        status: Option<ReadingStatus>,
        collection: Option<&str>,
        tag: Option<&str>,
        project: Option<&str>,
    ) -> Vec<SourceListRow> {
        db.with_connection(|connection| {
            list_sources(connection, sort, order, status, collection, tag, project)
        })
        .expect("the list query should run")
    }

    fn ids(rows: &[SourceListRow]) -> Vec<&str> {
        rows.iter().map(|row| row.id.as_str()).collect()
    }

    #[test]
    fn lists_live_rows_with_derived_columns_and_no_deleted_ones() {
        let (_temp, db) = open("sources-list-columns");
        insert_source(
            &db,
            "src-1",
            "Attention Is All You Need",
            Some(2017),
            "2026-01-01T00:00:00.000Z",
            "read",
            &["nlp", "Transformers"],
        );
        insert_source(
            &db,
            "src-2",
            "Queued import",
            None,
            "2026-02-01T00:00:00.000Z",
            "unread",
            &[],
        );
        db.with_connection(|connection| {
            connection.execute(
                "UPDATE sources SET deleted_at = '2026-03-01T00:00:00.000Z' WHERE id = ?1",
                params!["src-2"],
            )?;
            Ok(())
        })
        .expect("the soft delete should succeed");

        let rows = list(&db, SourceSort::Added, SortOrder::Desc, None, None, None);

        assert_eq!(ids(&rows), vec!["src-1"]);
        let row = &rows[0];
        assert_eq!(row.title, "Attention Is All You Need");
        assert_eq!(row.authors, "Doe, Jane");
        assert_eq!(row.year, Some(2017));
        assert_eq!(row.reading_status, ReadingStatus::Read);
        assert_eq!(row.cite_key, "key-src-1");
        assert_eq!(row.tags, vec!["nlp", "Transformers"]);
        assert!(!row.metadata_incomplete);
        assert_eq!(row.added_at, "2026-01-01T00:00:00.000Z");
    }

    #[test]
    fn sorts_by_added_year_and_title_with_nulls_last() {
        let (_temp, db) = open("sources-list-sort");
        insert_source(
            &db,
            "src-old",
            "Zebra",
            Some(2019),
            "2026-01-01T00:00:00.000Z",
            "unread",
            &[],
        );
        insert_source(
            &db,
            "src-new",
            "apple",
            None,
            "2026-03-01T00:00:00.000Z",
            "unread",
            &[],
        );
        insert_source(
            &db,
            "src-mid",
            "Mango",
            Some(2021),
            "2026-02-01T00:00:00.000Z",
            "unread",
            &[],
        );

        let added = list(&db, SourceSort::Added, SortOrder::Desc, None, None, None);
        assert_eq!(ids(&added), vec!["src-new", "src-mid", "src-old"]);

        let title = list(&db, SourceSort::Title, SortOrder::Asc, None, None, None);
        assert_eq!(ids(&title), vec!["src-new", "src-mid", "src-old"]);

        let year_desc = list(&db, SourceSort::Year, SortOrder::Desc, None, None, None);
        assert_eq!(ids(&year_desc), vec!["src-mid", "src-old", "src-new"]);

        let year_asc = list(&db, SourceSort::Year, SortOrder::Asc, None, None, None);
        assert_eq!(ids(&year_asc), vec!["src-old", "src-mid", "src-new"]);
    }

    #[test]
    fn composes_status_tag_and_collection_filters() {
        let (_temp, db) = open("sources-list-filters");
        insert_source(
            &db,
            "src-1",
            "One",
            Some(2020),
            "2026-01-01T00:00:00.000Z",
            "unread",
            &["ML", "review"],
        );
        insert_source(
            &db,
            "src-2",
            "Two",
            Some(2021),
            "2026-01-02T00:00:00.000Z",
            "read",
            &["ml"],
        );
        insert_source(
            &db,
            "src-3",
            "Three",
            Some(2022),
            "2026-01-03T00:00:00.000Z",
            "read",
            &["methods"],
        );
        db.with_connection(|connection| {
            connection.execute(
                "INSERT INTO collections (id, name) VALUES ('col-1', 'Chapter')",
                [],
            )?;
            connection.execute(
                "INSERT INTO collection_items (collection_id, source_id) VALUES ('col-1', 'src-1')",
                [],
            )?;
            connection.execute(
                "INSERT INTO collection_items (collection_id, source_id) VALUES ('col-1', 'src-2')",
                [],
            )?;
            Ok(())
        })
        .expect("the collection rows should insert");

        let by_status = list(
            &db,
            SourceSort::Added,
            SortOrder::Asc,
            Some(ReadingStatus::Read),
            None,
            None,
        );
        assert_eq!(ids(&by_status), vec!["src-2", "src-3"]);

        let by_tag = list(
            &db,
            SourceSort::Added,
            SortOrder::Asc,
            None,
            None,
            Some("ml"),
        );
        assert_eq!(ids(&by_tag), vec!["src-1", "src-2"]);

        let composed = list(
            &db,
            SourceSort::Added,
            SortOrder::Asc,
            Some(ReadingStatus::Read),
            Some("col-1"),
            Some("ml"),
        );
        assert_eq!(ids(&composed), vec!["src-2"]);

        let none = list(
            &db,
            SourceSort::Added,
            SortOrder::Asc,
            Some(ReadingStatus::Skimming),
            Some("col-1"),
            Some("ml"),
        );
        assert!(none.is_empty());
    }

    #[test]
    fn filters_to_project_members_and_composes_with_the_other_filters() {
        let (_temp, db) = open("sources-list-project");
        insert_source(
            &db,
            "src-1",
            "One",
            Some(2020),
            "2026-01-01T00:00:00.000Z",
            "unread",
            &["ML"],
        );
        insert_source(
            &db,
            "src-2",
            "Two",
            Some(2021),
            "2026-01-02T00:00:00.000Z",
            "read",
            &["ml"],
        );
        insert_source(
            &db,
            "src-3",
            "Three",
            Some(2022),
            "2026-01-03T00:00:00.000Z",
            "read",
            &["methods"],
        );
        db.with_connection(|connection| {
            connection.execute(
                "INSERT INTO projects (id, name) VALUES ('prj-1', 'Thesis')",
                [],
            )?;
            connection.execute(
                "INSERT INTO projects (id, name) VALUES ('prj-2', 'Grant')",
                [],
            )?;
            connection.execute(
                "INSERT INTO project_sources (project_id, source_id) VALUES ('prj-1', 'src-1')",
                [],
            )?;
            connection.execute(
                "INSERT INTO project_sources (project_id, source_id) VALUES ('prj-2', 'src-1')",
                [],
            )?;
            connection.execute(
                "INSERT INTO project_sources (project_id, source_id) VALUES ('prj-1', 'src-2')",
                [],
            )?;
            connection.execute(
                "INSERT INTO project_sources (project_id, source_id) VALUES ('prj-2', 'src-3')",
                [],
            )?;
            Ok(())
        })
        .expect("the project rows should insert");

        let thesis = list_scoped(
            &db,
            SourceSort::Added,
            SortOrder::Asc,
            None,
            None,
            None,
            Some("prj-1"),
        );
        assert_eq!(ids(&thesis), vec!["src-1", "src-2"]);

        let grant = list_scoped(
            &db,
            SourceSort::Added,
            SortOrder::Asc,
            None,
            None,
            None,
            Some("prj-2"),
        );
        assert_eq!(
            ids(&grant),
            vec!["src-1", "src-3"],
            "a paper may be in two projects"
        );

        // Composition: project + status + tag in any combination is the same
        // rows as applying each filter separately.
        let composed = list_scoped(
            &db,
            SourceSort::Added,
            SortOrder::Asc,
            Some(ReadingStatus::Read),
            None,
            Some("ml"),
            Some("prj-1"),
        );
        assert_eq!(ids(&composed), vec!["src-2"]);

        // Absent id is the pre-projects behaviour; an unknown id is empty.
        assert_eq!(
            ids(&list(
                &db,
                SourceSort::Added,
                SortOrder::Asc,
                None,
                None,
                None
            )),
            vec!["src-1", "src-2", "src-3"]
        );
        assert!(list_scoped(
            &db,
            SourceSort::Added,
            SortOrder::Asc,
            None,
            None,
            None,
            Some("missing")
        )
        .is_empty());

        // A soft-deleted member disappears; the membership row may remain.
        db.with_connection(|connection| {
            connection.execute(
                "UPDATE sources SET deleted_at = '2026-03-01T00:00:00.000Z' WHERE id = 'src-1'",
                [],
            )?;
            Ok(())
        })
        .expect("the soft delete should succeed");
        let after_delete = list_scoped(
            &db,
            SourceSort::Added,
            SortOrder::Asc,
            None,
            None,
            None,
            Some("prj-1"),
        );
        assert_eq!(ids(&after_delete), vec!["src-2"]);
    }

    #[test]
    fn reading_status_upgrades_and_never_downgrades() {
        let (_temp, db) = open("sources-status");
        insert_source(
            &db,
            "src-1",
            "One",
            None,
            "2026-01-01T00:00:00.000Z",
            "unread",
            &[],
        );

        let set = |status: ReadingStatus| {
            db.with_connection(|connection| Ok(set_reading_status(connection, "src-1", status)))
                .expect("the connection should be available")
        };

        let skimming = set(ReadingStatus::Skimming).expect("the upgrade should succeed");
        assert_eq!(skimming.reading_status, ReadingStatus::Skimming);

        let read = set(ReadingStatus::Read).expect("the upgrade should succeed");
        assert_eq!(read.reading_status, ReadingStatus::Read);

        let downgraded = set(ReadingStatus::Unread).expect("the no-op should succeed");
        assert_eq!(downgraded.reading_status, ReadingStatus::Read);
        assert_eq!(
            downgraded.updated_at, read.updated_at,
            "a downgrade must not write"
        );

        let stored: String = db
            .with_connection(|connection| {
                Ok(connection.query_row(
                    "SELECT reading_status FROM sources WHERE id = ?1",
                    params!["src-1"],
                    |row| row.get(0),
                )?)
            })
            .expect("the row should be readable");
        assert_eq!(stored, "read");
    }

    #[test]
    fn reports_a_missing_or_deleted_source_status_write() {
        let (_temp, db) = open("sources-status-missing");

        let missing = db
            .with_connection(|connection| {
                Ok(set_reading_status(
                    connection,
                    "missing",
                    ReadingStatus::Read,
                ))
            })
            .expect("the connection should be available");
        assert!(matches!(missing, Err(SourceStatusError::NotFound(ref id)) if id == "missing"));

        insert_source(
            &db,
            "src-1",
            "One",
            None,
            "2026-01-01T00:00:00.000Z",
            "unread",
            &[],
        );
        db.with_connection(|connection| {
            connection.execute(
                "UPDATE sources SET deleted_at = '2026-02-01T00:00:00.000Z' WHERE id = 'src-1'",
                [],
            )?;
            Ok(())
        })
        .expect("the soft delete should succeed");

        let deleted = db
            .with_connection(|connection| {
                Ok(set_reading_status(connection, "src-1", ReadingStatus::Read))
            })
            .expect("the connection should be available");
        assert!(matches!(deleted, Err(SourceStatusError::NotFound(_))));
    }
}
