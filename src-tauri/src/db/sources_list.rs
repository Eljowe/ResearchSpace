//! Read models for the library list and its reading status.
//!
//! The list is served from the derived columns on `sources` (`docs/DATA-MODEL.md`
//! section 2), so sorting and filtering stay in SQLite and never load the
//! authoritative `csl_json` for every row. Tag and project filters compose:
//! tags are matched through `json_each`, projects through `project_sources`.
//!
//! Reading status ranks `unread < skimming < read`. Automatic reports only ever
//! move forward and a lower request is ignored, which mirrors
//! `src/lib/readingStatus.ts` and UX section 14. The user's explicit choice is
//! passed as `manual` and writes the requested status in either direction.

use rusqlite::{named_params, Connection, OptionalExtension};
use serde::Serialize;
use thiserror::Error;

use super::projects::{self, ProjectError};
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
    LastRead,
}

impl SourceSort {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "added" => Some(Self::Added),
            "year" => Some(Self::Year),
            "title" => Some(Self::Title),
            "lastRead" => Some(Self::LastRead),
            _ => None,
        }
    }

    /// Newest first for dates, alphabetical for titles.
    pub fn default_order(self) -> SortOrder {
        match self {
            Self::Added | Self::Year | Self::LastRead => SortOrder::Desc,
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
    /// The stored `sources.abstract`, for display only (the board card's
    /// summary). Named `abstract_text` because `abstract` is a Rust keyword;
    /// the wire key stays `abstract`.
    #[serde(rename = "abstract")]
    pub abstract_text: Option<String>,
    /// The stored `sources.url`, for display only (the origin line).
    pub url: Option<String>,
    pub reading_status: ReadingStatus,
    pub cite_key: String,
    pub tags: Vec<String>,
    pub metadata_incomplete: bool,
    pub added_at: String,
    /// When the reader last opened the paper; null means never read.
    pub last_read_at: Option<String>,
}

/// The CSL record of one live source, as the exporters consume it; mirrors
/// `cslSourceRowSchema` in `src/services/contracts.ts`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CslSourceRow {
    pub source_id: String,
    pub cite_key: String,
    /// The stored `csl_json`, verbatim. A row whose record is `null` (the
    /// canonical column is NOT NULL and JSON-valid) yields an empty object so an
    /// exporter can still key it without failing the whole export.
    pub csl: serde_json::Value,
}

struct RawSourceListRow {
    id: String,
    title: String,
    authors: String,
    year: Option<i64>,
    container: Option<String>,
    abstract_text: Option<String>,
    url: Option<String>,
    reading_status: String,
    cite_key: String,
    tags_json: String,
    metadata_incomplete: i64,
    added_at: String,
    last_read_at: Option<String>,
}

fn raw_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<RawSourceListRow> {
    Ok(RawSourceListRow {
        id: row.get(0)?,
        title: row.get(1)?,
        authors: row.get(2)?,
        year: row.get(3)?,
        container: row.get(4)?,
        abstract_text: row.get(5)?,
        url: row.get(6)?,
        reading_status: row.get(7)?,
        cite_key: row.get(8)?,
        tags_json: row.get(9)?,
        metadata_incomplete: row.get(10)?,
        added_at: row.get(11)?,
        last_read_at: row.get(12)?,
    })
}

/// Live sources, filtered and sorted for the library table.
///
/// `reading_status`, `tag`, and `project_id` are optional and compose; a blank
/// `tag` never matches anything, matching the case-insensitive exact tag filter
/// used by `db::tags`. `project_id` narrows the list to the project's members
/// through `project_sources`; an id no project owns matches nothing, which the
/// command treats as an empty list rather than an error.
pub fn list_sources(
    connection: &Connection,
    sort: SourceSort,
    order: SortOrder,
    reading_status: Option<ReadingStatus>,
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
        // Never-read rows (`last_read_at IS NULL`) sort last in both directions.
        SourceSort::LastRead => {
            format!("(s.last_read_at IS NULL) ASC, s.last_read_at {order_sql}, s.id ASC")
        }
    };

    let sql = format!(
        "SELECT s.id, s.title, s.authors_text, s.year, s.container, s.abstract, s.url,
                s.reading_status, s.cite_key, s.tags_json, s.metadata_incomplete, s.added_at,
                s.last_read_at
           FROM sources s
          WHERE s.deleted_at IS NULL
            AND (:reading_status IS NULL OR s.reading_status = :reading_status)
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
                abstract_text: raw.abstract_text,
                url: raw.url,
                reading_status,
                cite_key: raw.cite_key,
                tags,
                metadata_incomplete: raw.metadata_incomplete != 0,
                added_at: raw.added_at,
                last_read_at: raw.last_read_at,
            })
        })
        .collect()
}

/// Live sources with the CSL record and cite key the exporters need.
///
/// Without `project_id` every live source is returned; with one, only that
/// project's members (the same `project_sources` EXISTS scope as
/// [`list_sources`]). An unknown project id is [`ProjectError::NotFound`], not
/// an empty list, because an export scoped to a project that does not exist is
/// a caller mistake rather than a legitimate empty result.
pub fn list_csl_sources(
    connection: &Connection,
    project_id: Option<&str>,
) -> Result<Vec<CslSourceRow>, ProjectError> {
    if let Some(project_id) = project_id {
        projects::ensure_project_exists(connection, project_id)?;
    }

    let mut statement = connection.prepare(
        "SELECT s.id, s.cite_key, s.csl_json
           FROM sources s
          WHERE s.deleted_at IS NULL
            AND (
              :project_id IS NULL OR EXISTS (
                SELECT 1 FROM project_sources ps
                 WHERE ps.project_id = :project_id AND ps.source_id = s.id
              )
            )
          ORDER BY s.added_at, s.id",
    )?;
    let rows = statement
        .query_map(named_params! { ":project_id": project_id }, |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;

    rows.into_iter()
        .map(|(source_id, cite_key, csl_json)| {
            let csl = serde_json::from_str::<serde_json::Value>(&csl_json).map_err(|error| {
                ProjectError::Db(DbError::Config(format!(
                    "the stored CSL for {source_id} could not be parsed: {error}"
                )))
            })?;
            let csl = match csl {
                serde_json::Value::Null => serde_json::Value::Object(serde_json::Map::new()),
                other => other,
            };
            Ok(CslSourceRow {
                source_id,
                cite_key,
                csl,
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

/// One source's last-read timestamp after a write; mirrors
/// `sourceLastReadSetResultSchema` in `src/services/contracts.ts`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceLastReadRow {
    pub id: String,
    pub last_read_at: String,
}

/// Records that the reader opened one live source, stamping the current UTC
/// time. Called on open rather than on every scroll, so the value stays stable
/// enough to sort by. An unknown or soft-deleted id is `NotFound`.
pub fn set_last_read(
    connection: &Connection,
    source_id: &str,
) -> Result<SourceLastReadRow, SourceStatusError> {
    let transaction = connection.unchecked_transaction()?;

    let timestamp: String =
        transaction.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |row| {
            row.get(0)
        })?;

    let updated = transaction.execute(
        "UPDATE sources
            SET last_read_at = :last_read_at
          WHERE id = :id AND deleted_at IS NULL",
        named_params! { ":last_read_at": timestamp, ":id": source_id },
    )?;
    if updated == 0 {
        return Err(SourceStatusError::NotFound(source_id.to_string()));
    }

    transaction.commit()?;

    Ok(SourceLastReadRow {
        id: source_id.to_string(),
        last_read_at: timestamp,
    })
}

/// Sets the reading status, never downgrading an automatic report.
///
/// `manual` marks the user's explicit choice: it writes `requested` in either
/// direction, including `read -> unread`. Without it, a request ranked at or
/// below the current status leaves the row untouched and returns the stored
/// status, so a late auto-upgrade can never undo a manual `read`. Only a write
/// updates `reading_status` and `updated_at`.
pub fn set_reading_status(
    connection: &Connection,
    source_id: &str,
    requested: ReadingStatus,
    manual: bool,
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

    let effective = if manual || requested.rank() > current_status.rank() {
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
        tag: Option<&str>,
    ) -> Vec<SourceListRow> {
        list_scoped(db, sort, order, status, tag, None)
    }

    fn list_scoped(
        db: &Db,
        sort: SourceSort,
        order: SortOrder,
        status: Option<ReadingStatus>,
        tag: Option<&str>,
        project: Option<&str>,
    ) -> Vec<SourceListRow> {
        db.with_connection(|connection| list_sources(connection, sort, order, status, tag, project))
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

        let rows = list(&db, SourceSort::Added, SortOrder::Desc, None, None);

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
    fn list_rows_carry_the_stored_abstract_and_url_and_report_absent_ones_as_null() {
        let (_temp, db) = open("sources-list-display");
        insert_source(
            &db,
            "src-details",
            "With details",
            Some(2020),
            "2026-01-01T00:00:00.000Z",
            "unread",
            &[],
        );
        insert_source(
            &db,
            "src-plain",
            "Without details",
            None,
            "2026-01-02T00:00:00.000Z",
            "unread",
            &[],
        );
        db.with_connection(|connection| {
            connection.execute(
                "UPDATE sources SET abstract = ?1, url = ?2 WHERE id = ?3",
                params![
                    "A one-sentence summary of the paper.",
                    "https://example.org/paper",
                    "src-details"
                ],
            )?;
            Ok(())
        })
        .expect("the display columns should update");

        let rows = list(&db, SourceSort::Added, SortOrder::Asc, None, None);

        assert_eq!(ids(&rows), vec!["src-details", "src-plain"]);
        let details = &rows[0];
        assert_eq!(
            details.abstract_text.as_deref(),
            Some("A one-sentence summary of the paper.")
        );
        assert_eq!(details.url.as_deref(), Some("https://example.org/paper"));

        // The wire keys are `abstract` and `url`; the Rust field name must not
        // leak as `abstractText`.
        let serialised = serde_json::to_value(details).expect("the row should serialise");
        assert_eq!(
            serialised["abstract"],
            "A one-sentence summary of the paper."
        );
        assert_eq!(serialised["url"], "https://example.org/paper");
        assert!(serialised.get("abstractText").is_none());

        let plain = &rows[1];
        assert_eq!(plain.abstract_text, None);
        assert_eq!(plain.url, None);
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

        let added = list(&db, SourceSort::Added, SortOrder::Desc, None, None);
        assert_eq!(ids(&added), vec!["src-new", "src-mid", "src-old"]);

        let title = list(&db, SourceSort::Title, SortOrder::Asc, None, None);
        assert_eq!(ids(&title), vec!["src-new", "src-mid", "src-old"]);

        let year_desc = list(&db, SourceSort::Year, SortOrder::Desc, None, None);
        assert_eq!(ids(&year_desc), vec!["src-mid", "src-old", "src-new"]);

        let year_asc = list(&db, SourceSort::Year, SortOrder::Asc, None, None);
        assert_eq!(ids(&year_asc), vec!["src-old", "src-mid", "src-new"]);
    }

    #[test]
    fn sorts_by_last_read_with_never_read_rows_last_in_both_directions() {
        let (_temp, db) = open("sources-list-last-read");
        insert_source(
            &db,
            "src-recent",
            "Recent",
            None,
            "2026-01-01T00:00:00.000Z",
            "read",
            &[],
        );
        insert_source(
            &db,
            "src-old",
            "Old",
            None,
            "2026-01-02T00:00:00.000Z",
            "read",
            &[],
        );
        insert_source(
            &db,
            "src-never",
            "Never",
            None,
            "2026-01-03T00:00:00.000Z",
            "unread",
            &[],
        );
        db.with_connection(|connection| {
            connection.execute(
                "UPDATE sources SET last_read_at = ?1 WHERE id = 'src-recent'",
                params!["2026-05-01T00:00:00.000Z"],
            )?;
            connection.execute(
                "UPDATE sources SET last_read_at = ?1 WHERE id = 'src-old'",
                params!["2026-02-01T00:00:00.000Z"],
            )?;
            Ok(())
        })
        .expect("the last-read stamps should update");

        let desc = list(&db, SourceSort::LastRead, SortOrder::Desc, None, None);
        assert_eq!(ids(&desc), vec!["src-recent", "src-old", "src-never"]);
        assert_eq!(
            desc[0].last_read_at.as_deref(),
            Some("2026-05-01T00:00:00.000Z"),
            "the row carries its last-read stamp"
        );
        assert_eq!(desc[2].last_read_at, None, "a never-read row stays null");

        let asc = list(&db, SourceSort::LastRead, SortOrder::Asc, None, None);
        assert_eq!(ids(&asc), vec!["src-old", "src-recent", "src-never"]);

        // The wire key is `lastReadAt`, matching `sourceListRowSchema`.
        let serialised = serde_json::to_value(&desc[0]).expect("the row should serialise");
        assert_eq!(serialised["lastReadAt"], "2026-05-01T00:00:00.000Z");
    }

    #[test]
    fn composes_status_and_tag_filters() {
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

        let by_status = list(
            &db,
            SourceSort::Added,
            SortOrder::Asc,
            Some(ReadingStatus::Read),
            None,
        );
        assert_eq!(ids(&by_status), vec!["src-2", "src-3"]);

        let by_tag = list(&db, SourceSort::Added, SortOrder::Asc, None, Some("ml"));
        assert_eq!(ids(&by_tag), vec!["src-1", "src-2"]);

        let composed = list(
            &db,
            SourceSort::Added,
            SortOrder::Asc,
            Some(ReadingStatus::Read),
            Some("ml"),
        );
        assert_eq!(ids(&composed), vec!["src-2"]);

        let none = list(
            &db,
            SourceSort::Added,
            SortOrder::Asc,
            Some(ReadingStatus::Skimming),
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
            Some("prj-1"),
        );
        assert_eq!(ids(&thesis), vec!["src-1", "src-2"]);

        let grant = list_scoped(
            &db,
            SourceSort::Added,
            SortOrder::Asc,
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
            Some("ml"),
            Some("prj-1"),
        );
        assert_eq!(ids(&composed), vec!["src-2"]);

        // Absent id is the pre-projects behaviour; an unknown id is empty.
        assert_eq!(
            ids(&list(&db, SourceSort::Added, SortOrder::Asc, None, None)),
            vec!["src-1", "src-2", "src-3"]
        );
        assert!(list_scoped(
            &db,
            SourceSort::Added,
            SortOrder::Asc,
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
            Some("prj-1"),
        );
        assert_eq!(ids(&after_delete), vec!["src-2"]);
    }

    #[test]
    fn reading_status_upgrades_automatically_and_a_manual_choice_can_downgrade() {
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

        let set = |status: ReadingStatus, manual: bool| {
            db.with_connection(|connection| {
                Ok(set_reading_status(connection, "src-1", status, manual))
            })
            .expect("the connection should be available")
        };

        let skimming = set(ReadingStatus::Skimming, false).expect("the upgrade should succeed");
        assert_eq!(skimming.reading_status, ReadingStatus::Skimming);

        let read = set(ReadingStatus::Read, false).expect("the upgrade should succeed");
        assert_eq!(read.reading_status, ReadingStatus::Read);

        let downgraded = set(ReadingStatus::Unread, false).expect("the no-op should succeed");
        assert_eq!(downgraded.reading_status, ReadingStatus::Read);
        assert_eq!(
            downgraded.updated_at, read.updated_at,
            "an automatic downgrade must not write"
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

        let manual = set(ReadingStatus::Unread, true).expect("the manual downgrade should write");
        assert_eq!(manual.reading_status, ReadingStatus::Unread);

        let stored: String = db
            .with_connection(|connection| {
                Ok(connection.query_row(
                    "SELECT reading_status FROM sources WHERE id = ?1",
                    params!["src-1"],
                    |row| row.get(0),
                )?)
            })
            .expect("the row should be readable");
        assert_eq!(stored, "unread", "the user's choice is stored exactly");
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
                    false,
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
                Ok(set_reading_status(
                    connection,
                    "src-1",
                    ReadingStatus::Read,
                    false,
                ))
            })
            .expect("the connection should be available");
        assert!(matches!(deleted, Err(SourceStatusError::NotFound(_))));
    }

    fn insert_csl_source(db: &Db, id: &str, cite_key: &str, csl_json: &str, added_at: &str) {
        db.with_connection(|connection| {
            connection.execute(
                "INSERT INTO sources (id, csl_json, cite_key, title, added_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
                params![id, csl_json, cite_key, format!("Title {id}"), added_at],
            )?;
            Ok(())
        })
        .expect("the CSL source row should insert");
    }

    fn csl_rows(db: &Db, project: Option<&str>) -> Vec<CslSourceRow> {
        db.with_connection(|connection| Ok(list_csl_sources(connection, project)))
            .expect("the connection should be available")
            .expect("the CSL list should query")
    }

    #[test]
    fn csl_rows_return_every_live_record_verbatim_and_null_as_an_empty_object() {
        let (_temp, db) = open("sources-csl-rows");
        let first = r#"{"type":"article-journal","title":"One","author":[{"family":"Doe","given":"Jane"}],"DOI":"10.1000/one"}"#;
        let second = r#"{"type":"book","title":"Two","publisher":"Press"}"#;
        insert_csl_source(&db, "src-1", "doe2020", first, "2026-01-01T00:00:00.000Z");
        insert_csl_source(&db, "src-2", "roe2021", second, "2026-01-02T00:00:00.000Z");
        insert_csl_source(&db, "src-3", "nullcsl", "null", "2026-01-03T00:00:00.000Z");

        let rows = csl_rows(&db, None);

        assert_eq!(rows.len(), 3);
        let one = rows
            .iter()
            .find(|row| row.source_id == "src-1")
            .expect("the first record should be listed");
        assert_eq!(one.cite_key, "doe2020");
        assert_eq!(
            one.csl,
            serde_json::from_str::<serde_json::Value>(first).expect("the fixture is valid JSON")
        );

        let two = rows
            .iter()
            .find(|row| row.source_id == "src-2")
            .expect("the second record should be listed");
        assert_eq!(two.cite_key, "roe2021");
        assert_eq!(
            two.csl,
            serde_json::from_str::<serde_json::Value>(second).expect("the fixture is valid JSON")
        );

        let null_row = rows
            .iter()
            .find(|row| row.source_id == "src-3")
            .expect("the null record should be listed");
        assert_eq!(
            null_row.csl,
            serde_json::json!({}),
            "a null canonical record is returned as an empty object"
        );
    }

    #[test]
    fn csl_rows_are_scoped_to_a_project_and_hide_deleted_sources() {
        let (_temp, db) = open("sources-csl-project");
        let csl = r#"{"type":"article-journal","title":"Paper"}"#;
        insert_csl_source(&db, "src-1", "one2020", csl, "2026-01-01T00:00:00.000Z");
        insert_csl_source(&db, "src-2", "two2021", csl, "2026-01-02T00:00:00.000Z");
        insert_csl_source(&db, "src-3", "three2022", csl, "2026-01-03T00:00:00.000Z");
        db.with_connection(|connection| {
            connection.execute(
                "INSERT INTO projects (id, name) VALUES ('prj-1', 'Thesis')",
                [],
            )?;
            connection.execute(
                "INSERT INTO project_sources (project_id, source_id) VALUES ('prj-1', 'src-1')",
                [],
            )?;
            connection.execute(
                "INSERT INTO project_sources (project_id, source_id) VALUES ('prj-1', 'src-2')",
                [],
            )?;
            Ok(())
        })
        .expect("the project should be seeded");

        let scoped: Vec<String> = csl_rows(&db, Some("prj-1"))
            .into_iter()
            .map(|row| row.source_id)
            .collect();
        assert_eq!(scoped, vec!["src-1", "src-2"]);

        let unknown = db
            .with_connection(|connection| Ok(list_csl_sources(connection, Some("missing"))))
            .expect("the connection should be available")
            .expect_err("an unknown project must not read as an empty scope");
        assert!(matches!(unknown, ProjectError::NotFound(ref id) if id == "missing"));

        db.with_connection(|connection| {
            connection.execute(
                "UPDATE sources SET deleted_at = '2026-02-01T00:00:00.000Z' WHERE id = 'src-1'",
                [],
            )?;
            Ok(())
        })
        .expect("the soft delete should succeed");
        let after_delete: Vec<String> = csl_rows(&db, Some("prj-1"))
            .into_iter()
            .map(|row| row.source_id)
            .collect();
        assert_eq!(after_delete, vec!["src-2"]);
    }
}
