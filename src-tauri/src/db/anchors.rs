//! Row access for `anchors` (TASKS M3-01, shared with M2-09/M3-05).
//!
//! An anchor stores the quote, the verbatim context around it, the resolved
//! offsets and the rendered rectangles. Its polymorphic owner keeps brief
//! claims, note references and annotations in one table; `owner_id` is not a
//! foreign key, so every writer sets it explicitly.
//!
//! `rects_json` is `[{page,x,y,w,h}]` in PDF points, top-left origin
//! (`docs/DATA-MODEL.md` section 2). Rects are parsed on read so the renderer
//! never has to parse JSON itself.

use rusqlite::{named_params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use super::DbError;

/// One rectangle in PDF points. Mirrors `anchorRectSchema` in
/// `src/services/contracts.ts`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AnchorRect {
    pub page: i64,
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

/// One `anchors` row with its rectangles parsed.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AnchorRow {
    pub id: String,
    pub source_id: String,
    pub section_id: Option<String>,
    pub owner_kind: String,
    pub owner_id: String,
    pub quote_index: i64,
    pub quote: String,
    pub page: Option<i64>,
    pub rects: Vec<AnchorRect>,
    pub prefix: String,
    pub suffix: String,
    pub char_start: Option<i64>,
    pub char_end: Option<i64>,
    pub method: String,
    pub confidence: f64,
    pub created_at: String,
    pub updated_at: String,
    pub orphaned_at: Option<String>,
}

/// The fields a new anchor needs; the id and timestamps are generated here.
#[derive(Debug, Clone)]
pub struct NewAnchor<'a> {
    pub source_id: &'a str,
    pub section_id: Option<&'a str>,
    pub owner_kind: &'a str,
    pub owner_id: &'a str,
    /// Index of the quote inside its claim. Annotations always use 0.
    pub quote_index: i64,
    pub quote: &'a str,
    pub prefix: &'a str,
    pub suffix: &'a str,
    pub page: Option<i64>,
    pub rects: &'a [AnchorRect],
    pub method: &'a str,
    pub confidence: f64,
    pub char_start: Option<i64>,
    pub char_end: Option<i64>,
}

const ANCHOR_COLUMNS: &str =
    "id, source_id, section_id, owner_kind, owner_id, quote_index, quote, \
     page, rects_json, prefix, suffix, char_start, char_end, method, confidence, created_at, \
     updated_at, orphaned_at";

fn parse_rects(json: &str) -> Result<Vec<AnchorRect>, DbError> {
    serde_json::from_str(json)
        .map_err(|error| DbError::Config(format!("an anchor has invalid rects_json: {error}")))
}

/// The [`ANCHOR_COLUMNS`] list qualified for a query that joins `anchors` as
/// `alias`, for [`joined_row`] to read.
pub fn columns_prefixed(alias: &str) -> String {
    ANCHOR_COLUMNS
        .split(',')
        .map(|column| format!("{alias}.{}", column.trim()))
        .collect::<Vec<_>>()
        .join(", ")
}

/// Reads one anchor from columns produced by [`columns_prefixed`], starting at
/// `offset`. A `LEFT JOIN` that finds no anchor fills every column with NULL,
/// which reads as `None` rather than an error.
pub fn joined_row(row: &rusqlite::Row<'_>, offset: usize) -> rusqlite::Result<Option<AnchorRow>> {
    let Some(id) = row.get::<_, Option<String>>(offset)? else {
        return Ok(None);
    };

    let rects_json: String = row.get(offset + 8)?;
    // JSON parsing is validated by the DDL CHECK; a corrupt value is a database
    // bug, so surface it as a SQLite error the command maps to E_INTERNAL.
    let rects = parse_rects(&rects_json).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(
            offset + 8,
            rusqlite::types::Type::Text,
            Box::new(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                error.to_string(),
            )),
        )
    })?;

    Ok(Some(AnchorRow {
        id,
        source_id: row.get(offset + 1)?,
        section_id: row.get(offset + 2)?,
        owner_kind: row.get(offset + 3)?,
        owner_id: row.get(offset + 4)?,
        quote_index: row.get(offset + 5)?,
        quote: row.get(offset + 6)?,
        page: row.get(offset + 7)?,
        rects,
        prefix: row.get(offset + 9)?,
        suffix: row.get(offset + 10)?,
        char_start: row.get(offset + 11)?,
        char_end: row.get(offset + 12)?,
        method: row.get(offset + 13)?,
        confidence: row.get(offset + 14)?,
        created_at: row.get(offset + 15)?,
        updated_at: row.get(offset + 16)?,
        orphaned_at: row.get(offset + 17)?,
    }))
}

fn row_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<AnchorRow> {
    joined_row(row, 0)?.ok_or_else(|| {
        rusqlite::Error::InvalidColumnType(0, "anchors.id".to_string(), rusqlite::types::Type::Null)
    })
}

/// Serialises rectangles for a write; shared with the annotations table.
pub fn rects_json(rects: &[AnchorRect]) -> Result<String, DbError> {
    serde_json::to_string(rects)
        .map_err(|error| DbError::Config(format!("the anchor rects could not be encoded: {error}")))
}

/// Inserts one anchor and returns the stored row.
pub fn insert_anchor(
    connection: &Connection,
    anchor: &NewAnchor<'_>,
) -> Result<AnchorRow, DbError> {
    let id = Uuid::now_v7().to_string();
    let timestamp: String =
        connection.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |row| {
            row.get(0)
        })?;
    let rects = rects_json(anchor.rects)?;

    connection.execute(
        "INSERT INTO anchors
             (id, source_id, section_id, owner_kind, owner_id, quote_index, quote, page,
              rects_json, prefix, suffix, char_start, char_end, method, confidence,
              created_at, updated_at)
         VALUES
             (:id, :source_id, :section_id, :owner_kind, :owner_id, :quote_index, :quote, :page,
              :rects_json, :prefix, :suffix, :char_start, :char_end, :method, :confidence,
              :created_at, :updated_at)",
        named_params! {
            ":id": id,
            ":source_id": anchor.source_id,
            ":section_id": anchor.section_id,
            ":owner_kind": anchor.owner_kind,
            ":owner_id": anchor.owner_id,
            ":quote_index": anchor.quote_index,
            ":quote": anchor.quote,
            ":page": anchor.page,
            ":rects_json": rects,
            ":prefix": anchor.prefix,
            ":suffix": anchor.suffix,
            ":char_start": anchor.char_start,
            ":char_end": anchor.char_end,
            ":method": anchor.method,
            ":confidence": anchor.confidence,
            ":created_at": timestamp,
            ":updated_at": timestamp,
        },
    )?;

    get_anchor(connection, &id)?
        .ok_or_else(|| DbError::Config("the inserted anchor disappeared".to_string()))
}

/// One anchor by id, or `None` when it no longer exists.
pub fn get_anchor(connection: &Connection, id: &str) -> Result<Option<AnchorRow>, DbError> {
    let row = connection
        .query_row(
            &format!("SELECT {ANCHOR_COLUMNS} FROM anchors WHERE id = :id"),
            named_params! { ":id": id },
            row_from_row,
        )
        .optional()?;
    Ok(row)
}

/// Deletes every brief-claim anchor belonging to one stored brief.
///
/// `owner_id` is `<brief id>:<claim id>`, so the brief id plus its colon select
/// exactly the anchors that save is about to replace. Another brief of the same
/// source (a different model or cache key) keeps its anchors, and anchors owned
/// by annotations or note references are never touched.
pub fn delete_brief_anchors(connection: &Connection, brief_id: &str) -> Result<usize, DbError> {
    let prefix = format!("{brief_id}:");
    let removed = connection.execute(
        "DELETE FROM anchors
          WHERE owner_kind = 'brief_claim'
            AND substr(owner_id, 1, length(:prefix)) = :prefix",
        named_params! { ":prefix": prefix },
    )?;
    Ok(removed)
}

/// Deletes every brief-claim anchor of one source, for when all its briefs go.
pub fn delete_brief_anchors_for_source(
    connection: &Connection,
    source_id: &str,
) -> Result<usize, DbError> {
    let removed = connection.execute(
        "DELETE FROM anchors WHERE source_id = :source_id AND owner_kind = 'brief_claim'",
        named_params! { ":source_id": source_id },
    )?;
    Ok(removed)
}

/// Deletes one anchor and reports whether a row was removed.
pub fn delete_anchor(connection: &Connection, id: &str) -> Result<bool, DbError> {
    let removed = connection.execute(
        "DELETE FROM anchors WHERE id = :id",
        named_params! { ":id": id },
    )?;
    Ok(removed > 0)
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
                params![id, r#"{"id":"x"}"#, "doe2024", "A paper"],
            )?;
            Ok(())
        })
        .expect("the source row should insert");
    }

    fn rects() -> Vec<AnchorRect> {
        vec![
            AnchorRect {
                page: 2,
                x: 72.0,
                y: 100.0,
                w: 220.0,
                h: 12.0,
            },
            AnchorRect {
                page: 2,
                x: 72.0,
                y: 116.0,
                w: 180.0,
                h: 12.0,
            },
        ]
    }

    fn anchor_for<'a>(page: Option<i64>, rects: &'a [AnchorRect]) -> NewAnchor<'a> {
        NewAnchor {
            source_id: "src-1",
            section_id: None,
            owner_kind: "annotation",
            owner_id: "ann-1",
            quote_index: 0,
            quote: "Routing is stable.",
            prefix: "we show that ",
            suffix: " across seeds",
            page,
            rects,
            method: "exact",
            confidence: 1.0,
            char_start: Some(10),
            char_end: Some(28),
        }
    }

    #[test]
    fn inserts_an_anchor_and_round_trips_its_rects() {
        let (_temp, db) = open("anchors-insert");
        insert_source(&db, "src-1");
        let rects = rects();

        let inserted = db
            .with_connection(|connection| insert_anchor(connection, &anchor_for(Some(2), &rects)))
            .expect("the anchor should insert");

        assert_eq!(inserted.source_id, "src-1");
        assert_eq!(inserted.owner_kind, "annotation");
        assert_eq!(inserted.owner_id, "ann-1");
        assert_eq!(inserted.page, Some(2));
        assert_eq!(inserted.rects, rects);
        assert_eq!(inserted.method, "exact");
        assert_eq!(inserted.confidence, 1.0);
        assert_eq!(inserted.char_start, Some(10));
        assert_eq!(inserted.char_end, Some(28));
        assert_eq!(inserted.quote_index, 0);

        let fetched = db
            .with_connection(|connection| get_anchor(connection, &inserted.id))
            .expect("the anchor should be readable")
            .expect("the anchor should exist");
        assert_eq!(fetched, inserted);
    }

    #[test]
    fn reads_an_anchor_through_a_joined_column_list() {
        let (_temp, db) = open("anchors-joined");
        insert_source(&db, "src-1");
        let rects = rects();
        let inserted = db
            .with_connection(|connection| insert_anchor(connection, &anchor_for(Some(2), &rects)))
            .expect("the anchor should insert");

        let (found, absent) = db
            .with_connection(|connection| {
                let mut statement = connection.prepare(&format!(
                    "SELECT sources.id, {}
                       FROM sources
                       LEFT JOIN anchors ON anchors.source_id = sources.id
                        AND sources.id = :match_source",
                    columns_prefixed("anchors"),
                ))?;

                let found = statement
                    .query_row(named_params! { ":match_source": "src-1" }, |row| {
                        joined_row(row, 1)
                    })?;
                let absent = statement
                    .query_row(named_params! { ":match_source": "src-2" }, |row| {
                        joined_row(row, 1)
                    })?;
                Ok((found, absent))
            })
            .expect("the join should be readable");

        assert_eq!(found, Some(inserted));
        assert_eq!(absent, None, "a left join without an anchor reads as none");
    }

    #[test]
    fn stores_an_orphan_without_a_page() {
        let (_temp, db) = open("anchors-orphan");
        insert_source(&db, "src-1");
        let empty: Vec<AnchorRect> = Vec::new();
        let mut orphan = anchor_for(None, &empty);
        orphan.method = "orphan";
        orphan.confidence = 0.0;
        orphan.char_start = None;
        orphan.char_end = None;

        let inserted = db
            .with_connection(|connection| insert_anchor(connection, &orphan))
            .expect("an orphan should insert");
        assert_eq!(inserted.page, None);
        assert!(inserted.rects.is_empty());
    }

    #[test]
    fn rejects_an_orphan_that_keeps_a_page() {
        let (_temp, db) = open("anchors-orphan-page");
        insert_source(&db, "src-1");
        let empty: Vec<AnchorRect> = Vec::new();
        let mut orphan = anchor_for(Some(3), &empty);
        orphan.method = "orphan";

        let outcome = db.with_connection(|connection| insert_anchor(connection, &orphan));
        assert!(
            matches!(outcome, Err(DbError::Sqlite(_))),
            "the CHECK forbids a page on an orphan anchor"
        );
    }

    #[test]
    fn deletes_an_anchor_and_reports_a_missing_id() {
        let (_temp, db) = open("anchors-delete");
        insert_source(&db, "src-1");
        let empty: Vec<AnchorRect> = Vec::new();
        let inserted = db
            .with_connection(|connection| insert_anchor(connection, &anchor_for(Some(1), &empty)))
            .expect("the anchor should insert");

        let removed = db
            .with_connection(|connection| delete_anchor(connection, &inserted.id))
            .expect("the delete should run");
        assert!(removed);
        assert_eq!(
            db.with_connection(|connection| get_anchor(connection, &inserted.id))
                .expect("the read should run"),
            None
        );
        assert!(!db
            .with_connection(|connection| delete_anchor(connection, &inserted.id))
            .expect("the second delete should run"));
    }
}
