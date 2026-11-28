//! Row access for `annotations` (TASKS M3-01, M3-02).
//!
//! An annotation owns the rendered rectangles the user selected; its anchor
//! owns the quote, page and resolver method. Creation writes both rows in one
//! transaction so there is never an annotation without its anchor. Reads join
//! the anchor back in for the overlay and the rail.
//!
//! Deletion is a hard delete: the renderer defers the call for its 5 s undo, so
//! a row that reaches this module is meant to be gone. The anchor created for
//! the annotation is removed with it; anchors owned by note refs or brief claims
//! are never touched.

use rusqlite::{named_params, Connection, OptionalExtension};
use serde::Serialize;
use thiserror::Error;
use uuid::Uuid;

use super::anchors::{self, AnchorRect, AnchorRow, NewAnchor};
use super::DbError;

/// One `annotations` row plus its anchor.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AnnotationRow {
    pub id: String,
    pub source_id: String,
    pub anchor_id: Option<String>,
    pub kind: String,
    pub color: String,
    pub page: i64,
    pub rects: Vec<AnchorRect>,
    pub body_md: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub anchor: Option<AnchorRow>,
}

/// The fields a new annotation and its anchor need.
#[derive(Debug, Clone)]
pub struct NewAnnotation<'a> {
    pub source_id: &'a str,
    pub kind: &'a str,
    pub color: &'a str,
    pub body_md: Option<&'a str>,
    pub quote: &'a str,
    pub prefix: &'a str,
    pub suffix: &'a str,
    pub page: i64,
    pub rects: &'a [AnchorRect],
    pub method: &'a str,
    pub confidence: f64,
    pub char_start: i64,
    pub char_end: i64,
}

/// The geometry a re-extraction re-found for one annotation's anchor.
#[derive(Debug, Clone)]
pub struct AnchorGeometryUpdate<'a> {
    pub page: i64,
    pub rects: &'a [AnchorRect],
    pub char_start: i64,
    pub char_end: i64,
    pub prefix: &'a str,
    pub suffix: &'a str,
    pub method: &'a str,
    pub confidence: f64,
}

/// Failures from an annotation write.
#[derive(Debug, Error)]
pub enum AnnotationError {
    #[error("no annotation with id {0}")]
    NotFound(String),
    #[error("annotation {0} has no anchor to re-anchor")]
    AnchorMissing(String),
    #[error("no source with id {0}")]
    SourceNotFound(String),
    #[error(transparent)]
    Db(#[from] DbError),
}

impl From<rusqlite::Error> for AnnotationError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Db(DbError::from(error))
    }
}

const ANNOTATION_COLUMNS: &str =
    "id, source_id, anchor_id, kind, color, page, rects_json, body_md, created_at, updated_at";

/// [`ANNOTATION_COLUMNS`] qualified for the list query's join; the anchor
/// columns follow, so [`anchors::joined_row`] reads from offset 10.
const ANNOTATION_JOINED_COLUMNS: &str = "annotations.id, annotations.source_id, \
     annotations.anchor_id, annotations.kind, annotations.color, annotations.page, \
     annotations.rects_json, annotations.body_md, annotations.created_at, \
     annotations.updated_at";

fn parse_rects(json: &str) -> Result<Vec<AnchorRect>, DbError> {
    serde_json::from_str(json)
        .map_err(|error| DbError::Config(format!("an annotation has invalid rects_json: {error}")))
}

fn annotation_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<AnnotationRow> {
    let rects_json: String = row.get(6)?;
    let rects = parse_rects(&rects_json).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(
            6,
            rusqlite::types::Type::Text,
            Box::new(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                error.to_string(),
            )),
        )
    })?;

    Ok(AnnotationRow {
        id: row.get(0)?,
        source_id: row.get(1)?,
        anchor_id: row.get(2)?,
        kind: row.get(3)?,
        color: row.get(4)?,
        page: row.get(5)?,
        rects,
        body_md: row.get(7)?,
        created_at: row.get(8)?,
        updated_at: row.get(9)?,
        anchor: None,
    })
}

fn joined_annotation_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<AnnotationRow> {
    let mut annotation = annotation_from_row(row)?;
    annotation.anchor = anchors::joined_row(row, 10)?;
    Ok(annotation)
}

fn attach_anchor(
    connection: &Connection,
    mut annotation: AnnotationRow,
) -> Result<AnnotationRow, DbError> {
    annotation.anchor = match annotation.anchor_id.as_deref() {
        Some(id) => anchors::get_anchor(connection, id)?,
        None => None,
    };
    Ok(annotation)
}

fn source_exists(connection: &Connection, source_id: &str) -> Result<bool, DbError> {
    let found: Option<String> = connection
        .query_row(
            "SELECT id FROM sources WHERE id = :id AND deleted_at IS NULL",
            named_params! { ":id": source_id },
            |row| row.get(0),
        )
        .optional()?;
    Ok(found.is_some())
}

/// Every live annotation of one paper, page then position order.
pub fn list_annotations(
    connection: &Connection,
    source_id: &str,
) -> Result<Vec<AnnotationRow>, DbError> {
    let mut statement = connection.prepare(&format!(
        "SELECT {ANNOTATION_JOINED_COLUMNS}, {anchor_columns}
           FROM annotations
           LEFT JOIN anchors ON anchors.id = annotations.anchor_id
          WHERE annotations.source_id = :source_id
            AND annotations.deleted_at IS NULL
          ORDER BY annotations.page, annotations.created_at, annotations.id",
        anchor_columns = anchors::columns_prefixed("anchors"),
    ))?;
    let rows = statement
        .query_map(
            named_params! { ":source_id": source_id },
            joined_annotation_from_row,
        )?
        .collect::<Result<Vec<_>, _>>()?;

    Ok(rows)
}

/// One live annotation by id.
pub fn get_annotation(connection: &Connection, id: &str) -> Result<Option<AnnotationRow>, DbError> {
    let row = connection
        .query_row(
            &format!(
                "SELECT {ANNOTATION_COLUMNS} FROM annotations WHERE id = :id AND deleted_at IS NULL"
            ),
            named_params! { ":id": id },
            annotation_from_row,
        )
        .optional()?;

    match row {
        Some(annotation) => Ok(Some(attach_anchor(connection, annotation)?)),
        None => Ok(None),
    }
}

/// Inserts one annotation and the anchor that owns its quote, atomically.
pub fn create_annotation(
    connection: &Connection,
    input: &NewAnnotation<'_>,
) -> Result<AnnotationRow, AnnotationError> {
    let transaction = connection.unchecked_transaction()?;

    if !source_exists(&transaction, input.source_id)? {
        return Err(AnnotationError::SourceNotFound(input.source_id.to_string()));
    }

    let id = Uuid::now_v7().to_string();
    let timestamp: String =
        transaction.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |row| {
            row.get(0)
        })?;

    let anchor = anchors::insert_anchor(
        &transaction,
        &NewAnchor {
            source_id: input.source_id,
            section_id: None,
            owner_kind: "annotation",
            owner_id: &id,
            quote_index: 0,
            quote: input.quote,
            prefix: input.prefix,
            suffix: input.suffix,
            page: Some(input.page),
            rects: input.rects,
            method: input.method,
            confidence: input.confidence,
            char_start: Some(input.char_start),
            char_end: Some(input.char_end),
        },
    )?;

    let rects = anchors::rects_json(input.rects)?;
    transaction.execute(
        "INSERT INTO annotations
             (id, source_id, anchor_id, kind, color, page, rects_json, body_md,
              created_at, updated_at)
         VALUES
             (:id, :source_id, :anchor_id, :kind, :color, :page, :rects_json, :body_md,
              :created_at, :updated_at)",
        named_params! {
            ":id": id,
            ":source_id": input.source_id,
            ":anchor_id": anchor.id,
            ":kind": input.kind,
            ":color": input.color,
            ":page": input.page,
            ":rects_json": rects,
            ":body_md": input.body_md,
            ":created_at": timestamp,
            ":updated_at": timestamp,
        },
    )?;

    transaction.commit()?;

    get_annotation(connection, &id)?.ok_or_else(|| {
        AnnotationError::Db(DbError::Config(
            "the inserted annotation disappeared".to_string(),
        ))
    })
}

/// Updates the colour and/or body; `None` keeps the stored value, and an empty
/// body clears it back to NULL.
pub fn update_annotation(
    connection: &Connection,
    id: &str,
    color: Option<&str>,
    body_md: Option<&str>,
) -> Result<AnnotationRow, AnnotationError> {
    let has_color = color.is_some();
    let has_body = body_md.is_some();

    let updated = connection.execute(
        "UPDATE annotations
            SET color = CASE WHEN :has_color = 1 THEN :color ELSE color END,
                body_md = CASE WHEN :has_body = 1 THEN NULLIF(:body_md, '') ELSE body_md END,
                updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE id = :id
            AND deleted_at IS NULL",
        named_params! {
            ":has_color": i64::from(has_color),
            ":has_body": i64::from(has_body),
            ":color": color.unwrap_or(""),
            ":body_md": body_md.unwrap_or(""),
            ":id": id,
        },
    )?;

    if updated == 0 {
        return Err(AnnotationError::NotFound(id.to_string()));
    }

    get_annotation(connection, id)?.ok_or_else(|| AnnotationError::NotFound(id.to_string()))
}

/// Moves one annotation and its anchor to new geometry, or orphans the anchor.
///
/// Both rows move in one transaction so the overlay and the anchor never
/// disagree about where the highlight is. `geometry: None` marks the anchor an
/// orphan: page, rects, offsets and confidence are cleared and `orphaned_at` is
/// stamped, while the annotation keeps its page and rects as the last known
/// spot for "Locate manually".
pub fn reanchor_annotation(
    connection: &Connection,
    id: &str,
    geometry: Option<&AnchorGeometryUpdate<'_>>,
) -> Result<AnnotationRow, AnnotationError> {
    let transaction = connection.unchecked_transaction()?;

    let stored: Option<Option<String>> = transaction
        .query_row(
            "SELECT anchor_id FROM annotations WHERE id = :id AND deleted_at IS NULL",
            named_params! { ":id": id },
            |row| row.get(0),
        )
        .optional()?;

    let Some(anchor_id) = stored else {
        return Err(AnnotationError::NotFound(id.to_string()));
    };
    let Some(anchor_id) = anchor_id else {
        return Err(AnnotationError::AnchorMissing(id.to_string()));
    };

    match geometry {
        Some(geometry) => {
            let rects = anchors::rects_json(geometry.rects)?;

            let updated = transaction.execute(
                "UPDATE anchors
                    SET page = :page,
                        rects_json = :rects_json,
                        char_start = :char_start,
                        char_end = :char_end,
                        prefix = :prefix,
                        suffix = :suffix,
                        method = :method,
                        confidence = :confidence,
                        orphaned_at = NULL,
                        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
                  WHERE id = :anchor_id",
                named_params! {
                    ":page": geometry.page,
                    ":rects_json": rects,
                    ":char_start": geometry.char_start,
                    ":char_end": geometry.char_end,
                    ":prefix": geometry.prefix,
                    ":suffix": geometry.suffix,
                    ":method": geometry.method,
                    ":confidence": geometry.confidence,
                    ":anchor_id": anchor_id,
                },
            )?;
            if updated == 0 {
                return Err(AnnotationError::AnchorMissing(id.to_string()));
            }

            transaction.execute(
                "UPDATE annotations
                    SET page = :page,
                        rects_json = :rects_json,
                        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
                  WHERE id = :id",
                named_params! {
                    ":page": geometry.page,
                    ":rects_json": rects,
                    ":id": id,
                },
            )?;
        }
        None => {
            let updated = transaction.execute(
                "UPDATE anchors
                    SET method = 'orphan',
                        page = NULL,
                        rects_json = '[]',
                        char_start = NULL,
                        char_end = NULL,
                        confidence = 0,
                        orphaned_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'),
                        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
                  WHERE id = :anchor_id",
                named_params! { ":anchor_id": anchor_id },
            )?;
            if updated == 0 {
                return Err(AnnotationError::AnchorMissing(id.to_string()));
            }
        }
    }

    transaction.commit()?;

    get_annotation(connection, id)?.ok_or_else(|| AnnotationError::NotFound(id.to_string()))
}

/// Hard-deletes one annotation and the anchor it owns.
pub fn delete_annotation(connection: &Connection, id: &str) -> Result<(), AnnotationError> {
    let transaction = connection.unchecked_transaction()?;

    let anchor_id: Option<String> = transaction
        .query_row(
            "SELECT anchor_id FROM annotations WHERE id = :id AND deleted_at IS NULL",
            named_params! { ":id": id },
            |row| row.get(0),
        )
        .optional()?;

    let Some(anchor_id) = anchor_id else {
        return Err(AnnotationError::NotFound(id.to_string()));
    };

    transaction.execute(
        "DELETE FROM annotations WHERE id = :id",
        named_params! { ":id": id },
    )?;

    // Only an anchor this annotation owns is removed; a shared note-ref or
    // brief-claim anchor with the same id (impossible in practice) is kept.
    transaction.execute(
        "DELETE FROM anchors WHERE id = :id AND owner_kind = 'annotation'",
        named_params! { ":id": anchor_id },
    )?;

    transaction.commit()?;
    Ok(())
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
        vec![AnchorRect {
            page: 2,
            x: 72.0,
            y: 100.0,
            w: 220.0,
            h: 12.0,
        }]
    }

    fn annotation_for<'a>(rects: &'a [AnchorRect]) -> NewAnnotation<'a> {
        NewAnnotation {
            source_id: "src-1",
            kind: "highlight",
            color: "yellow",
            body_md: None,
            quote: "Routing is stable.",
            prefix: "we show that ",
            suffix: " across seeds",
            page: 2,
            rects,
            method: "exact",
            confidence: 1.0,
            char_start: 10,
            char_end: 28,
        }
    }

    fn create(db: &Db, input: &NewAnnotation<'_>) -> AnnotationRow {
        db.with_connection(|connection| Ok(create_annotation(connection, input)))
            .expect("the connection should be available")
            .expect("the annotation should insert")
    }

    #[test]
    fn creates_an_annotation_with_its_anchor_and_lists_it() {
        let (_temp, db) = open("annotations-create");
        insert_source(&db, "src-1");
        let rects = rects();

        let created = create(&db, &annotation_for(&rects));
        assert_eq!(created.source_id, "src-1");
        assert_eq!(created.kind, "highlight");
        assert_eq!(created.color, "yellow");
        assert_eq!(created.page, 2);
        assert_eq!(created.rects, rects);
        assert_eq!(created.body_md, None);

        let anchor = created
            .anchor
            .as_ref()
            .expect("the anchor should be joined");
        assert_eq!(anchor.owner_kind, "annotation");
        assert_eq!(anchor.owner_id, created.id);
        assert_eq!(anchor.page, Some(2));
        assert_eq!(anchor.quote, "Routing is stable.");
        assert_eq!(anchor.rects, rects);

        let listed = db
            .with_connection(|connection| list_annotations(connection, "src-1"))
            .expect("the list should run");
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0], created);
    }

    #[test]
    fn stores_a_note_body_and_updates_colour_and_body() {
        let (_temp, db) = open("annotations-update");
        insert_source(&db, "src-1");
        let rects = rects();
        let mut input = annotation_for(&rects);
        input.kind = "note";
        input.color = "green";
        input.body_md = Some("Check the appendix.");
        let created = create(&db, &input);
        assert_eq!(created.body_md.as_deref(), Some("Check the appendix."));

        let updated = db
            .with_connection(|connection| {
                Ok(update_annotation(
                    connection,
                    &created.id,
                    Some("pink"),
                    Some("Reworded."),
                ))
            })
            .expect("the connection should be available")
            .expect("the update should run");
        assert_eq!(updated.color, "pink");
        assert_eq!(updated.body_md.as_deref(), Some("Reworded."));

        let cleared = db
            .with_connection(|connection| {
                Ok(update_annotation(connection, &created.id, None, Some("")))
            })
            .expect("the connection should be available")
            .expect("the clear should run");
        assert_eq!(cleared.color, "pink");
        assert_eq!(cleared.body_md, None);
    }

    #[test]
    fn updates_report_a_missing_annotation() {
        let (_temp, db) = open("annotations-update-missing");
        let outcome = db
            .with_connection(|connection| Ok(update_annotation(connection, "missing", None, None)))
            .expect("the connection should be available");
        assert!(matches!(outcome, Err(AnnotationError::NotFound(ref id)) if id == "missing"));
    }

    #[test]
    fn deletes_the_annotation_and_its_anchor() {
        let (_temp, db) = open("annotations-delete");
        insert_source(&db, "src-1");
        let rects = rects();
        let created = create(&db, &annotation_for(&rects));
        let anchor_id = created.anchor.as_ref().expect("anchor").id.clone();

        db.with_connection(|connection| Ok(delete_annotation(connection, &created.id)))
            .expect("the connection should be available")
            .expect("the delete should run");

        assert!(db
            .with_connection(|connection| get_annotation(connection, &created.id))
            .expect("the read should run")
            .is_none());
        assert!(db
            .with_connection(|connection| anchors::get_anchor(connection, &anchor_id))
            .expect("the anchor read should run")
            .is_none());

        let outcome = db
            .with_connection(|connection| Ok(delete_annotation(connection, &created.id)))
            .expect("the connection should be available");
        assert!(matches!(outcome, Err(AnnotationError::NotFound(_))));
    }

    #[test]
    fn reports_a_missing_source() {
        let (_temp, db) = open("annotations-source-missing");
        let rects = rects();
        let outcome = db
            .with_connection(|connection| {
                Ok(create_annotation(connection, &annotation_for(&rects)))
            })
            .expect("the connection should be available");
        assert!(matches!(outcome, Err(AnnotationError::SourceNotFound(ref id)) if id == "src-1"));
    }

    #[test]
    fn reanchors_both_rows_to_the_new_geometry() {
        let (_temp, db) = open("annotations-reanchor");
        insert_source(&db, "src-1");
        let rects = rects();
        let created = create(&db, &annotation_for(&rects));

        let moved = vec![AnchorRect {
            page: 5,
            x: 80.0,
            y: 200.0,
            w: 200.0,
            h: 12.0,
        }];
        let geometry = AnchorGeometryUpdate {
            page: 5,
            rects: &moved,
            char_start: 1200,
            char_end: 1218,
            prefix: "a shifted ",
            suffix: " in the new text",
            method: "context",
            confidence: 0.75,
        };

        let reanchored = db
            .with_connection(|connection| {
                Ok(reanchor_annotation(
                    connection,
                    &created.id,
                    Some(&geometry),
                ))
            })
            .expect("the connection should be available")
            .expect("the re-anchor should run");

        assert_eq!(reanchored.page, 5);
        assert_eq!(reanchored.rects, moved);
        assert_eq!(reanchored.kind, "highlight");
        assert_eq!(reanchored.color, "yellow");

        let anchor = reanchored
            .anchor
            .as_ref()
            .expect("the anchor should be joined");
        assert_eq!(anchor.page, Some(5));
        assert_eq!(anchor.rects, moved);
        assert_eq!(anchor.char_start, Some(1200));
        assert_eq!(anchor.char_end, Some(1218));
        assert_eq!(anchor.prefix, "a shifted ");
        assert_eq!(anchor.suffix, " in the new text");
        assert_eq!(anchor.method, "context");
        assert_eq!(anchor.confidence, 0.75);
        assert_eq!(anchor.orphaned_at, None);
        assert_eq!(anchor.quote, "Routing is stable.");
    }

    #[test]
    fn orphans_the_anchor_and_keeps_the_annotation_geometry() {
        let (_temp, db) = open("annotations-orphan");
        insert_source(&db, "src-1");
        let rects = rects();
        let created = create(&db, &annotation_for(&rects));

        let orphaned = db
            .with_connection(|connection| Ok(reanchor_annotation(connection, &created.id, None)))
            .expect("the connection should be available")
            .expect("the orphan should store");

        // The annotation keeps the last known spot for "Locate manually".
        assert_eq!(orphaned.page, 2);
        assert_eq!(orphaned.rects, rects);

        let anchor = orphaned
            .anchor
            .as_ref()
            .expect("the anchor should be joined");
        assert_eq!(anchor.method, "orphan");
        assert_eq!(anchor.page, None);
        assert!(anchor.rects.is_empty());
        assert_eq!(anchor.char_start, None);
        assert_eq!(anchor.char_end, None);
        assert_eq!(anchor.confidence, 0.0);
        assert!(anchor.orphaned_at.is_some());
        assert_eq!(anchor.quote, "Routing is stable.");
    }

    #[test]
    fn reanchor_reports_missing_ids_and_missing_anchors() {
        let (_temp, db) = open("annotations-reanchor-missing");
        insert_source(&db, "src-1");

        let missing = db
            .with_connection(|connection| Ok(reanchor_annotation(connection, "missing", None)))
            .expect("the connection should be available");
        assert!(matches!(missing, Err(AnnotationError::NotFound(ref id)) if id == "missing"));

        let rects = rects();
        let created = create(&db, &annotation_for(&rects));
        db.with_connection(|connection| {
            connection.execute(
                "UPDATE annotations SET anchor_id = NULL WHERE id = :id",
                named_params! { ":id": created.id },
            )?;
            Ok(())
        })
        .expect("the anchor should detach");

        let detached = db
            .with_connection(|connection| Ok(reanchor_annotation(connection, &created.id, None)))
            .expect("the connection should be available");
        assert!(matches!(detached, Err(AnnotationError::AnchorMissing(_))));
    }

    #[test]
    fn reanchoring_twice_with_the_same_geometry_is_stable() {
        let (_temp, db) = open("annotations-reanchor-stable");
        insert_source(&db, "src-1");
        let rects = rects();
        let created = create(&db, &annotation_for(&rects));

        let moved = rects.clone();
        let geometry = AnchorGeometryUpdate {
            page: 2,
            rects: &moved,
            char_start: 10,
            char_end: 28,
            prefix: "we show that ",
            suffix: " across seeds",
            method: "exact",
            confidence: 1.0,
        };

        let first = db
            .with_connection(|connection| {
                Ok(reanchor_annotation(
                    connection,
                    &created.id,
                    Some(&geometry),
                ))
            })
            .expect("the connection should be available")
            .expect("the first re-anchor should run");
        let second = db
            .with_connection(|connection| {
                Ok(reanchor_annotation(
                    connection,
                    &created.id,
                    Some(&geometry),
                ))
            })
            .expect("the connection should be available")
            .expect("the second re-anchor should run");

        assert_eq!(second.page, first.page);
        assert_eq!(second.rects, first.rects);
        let first_anchor = first.anchor.as_ref().expect("the anchor should be joined");
        let second_anchor = second.anchor.as_ref().expect("the anchor should be joined");
        assert_eq!(second_anchor.page, first_anchor.page);
        assert_eq!(second_anchor.rects, first_anchor.rects);
        assert_eq!(second_anchor.char_start, first_anchor.char_start);
        assert_eq!(second_anchor.char_end, first_anchor.char_end);
        assert_eq!(second_anchor.method, first_anchor.method);
        assert_eq!(second_anchor.orphaned_at, None);
    }

    #[test]
    fn lists_in_page_order() {
        let (_temp, db) = open("annotations-order");
        insert_source(&db, "src-1");
        let rects = rects();

        let mut later = annotation_for(&rects);
        later.page = 4;
        later.quote = "Later quote.";
        create(&db, &later);
        let mut earlier = annotation_for(&rects);
        earlier.page = 1;
        earlier.quote = "Earlier quote.";
        create(&db, &earlier);

        let listed = db
            .with_connection(|connection| list_annotations(connection, "src-1"))
            .expect("the list should run");
        assert_eq!(
            listed.iter().map(|row| row.page).collect::<Vec<_>>(),
            vec![1, 4]
        );
    }
}
