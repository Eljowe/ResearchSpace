//! Row access for `note_refs` (TASKS M3-05, M3-06).
//!
//! A note's references are derived from its Markdown markers (`[@key]` and
//! `[@key, p. 12]`) and reconciled into `note_refs` by `note_refs_sync`; the
//! citation picker can also save a passage explicitly with `save_passage_ref`.
//!
//! ## Passage resolution split
//!
//! M3-01 (text selection) has not shipped, so a passage citation has no
//! selected text yet. The honest split is:
//!
//! - this module persists what it has: the cite key, locator and quote, with
//!   `anchor_id` and `page` NULL. A row with `anchor_id IS NULL` is **pending**.
//! - the renderer resolves a pending row against the PDF on open with
//!   `src/lib/anchor/resolve.ts`; the `anchors` table stays the renderer's
//!   responsibility (the shipped CHECK only accepts exact/fuzzy/context/orphan,
//!   so writing a fake `manual` anchor row here would be a lie).
//!
//! `prefix`/`suffix` are accepted by `save_passage_ref` for the future
//! resolver but are not persisted: `note_refs` has no columns for them and the
//! renderer owns the anchor row that will. The quote alone is enough to show the
//! citation and to seed a later resolution.
//!
//! Repeats never duplicate: `note_refs_sync` and `save_passage_ref` upsert on
//! `(note_id, source_id, locator)`, with NULL locators compared null-safely.

use std::collections::{HashMap, HashSet};

use rusqlite::{named_params, Connection, OptionalExtension};
use serde::Serialize;
use thiserror::Error;
use uuid::Uuid;

use super::DbError;

/// One `note_refs` row, serialised to the renderer.
///
/// Mirrors `noteRefRecordSchema` in `src/services/contracts.ts`. `anchor_id` and
/// `page` stay null until the renderer has anchored the passage.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteRefRow {
    pub id: String,
    pub note_id: String,
    pub source_id: String,
    pub cite_key: String,
    pub locator: Option<String>,
    pub quote: Option<String>,
    pub page: Option<i64>,
    pub anchor_id: Option<String>,
    pub created_at: String,
}

/// Failures from a note-ref write. A missing or deleted note is `NotFound`;
/// every other failure is a database problem.
#[derive(Debug, Error)]
pub enum NoteRefError {
    #[error("no note with id {0}")]
    NotFound(String),
    #[error("no source with id {0}")]
    SourceNotFound(String),
    #[error(transparent)]
    Db(#[from] DbError),
}

impl From<rusqlite::Error> for NoteRefError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Db(DbError::from(error))
    }
}

/// One parsed `[@key]` / `[@key, locator]` marker.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedMarker {
    pub cite_key: String,
    pub locator: Option<String>,
}

const NOTE_REF_COLUMNS: &str =
    "id, note_id, source_id, cite_key, locator, quote, page, anchor_id, created_at";

fn row_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<NoteRefRow> {
    Ok(NoteRefRow {
        id: row.get(0)?,
        note_id: row.get(1)?,
        source_id: row.get(2)?,
        cite_key: row.get(3)?,
        locator: row.get(4)?,
        quote: row.get(5)?,
        page: row.get(6)?,
        anchor_id: row.get(7)?,
        created_at: row.get(8)?,
    })
}

fn collapse_whitespace(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Mirrors `normalizeNoteRefLocator` in `src/lib/anchor/noteRef.ts`.
pub fn normalize_locator(locator: Option<&str>) -> Option<String> {
    let text = collapse_whitespace(locator?);
    if text.is_empty() {
        return None;
    }

    let lower = text.to_lowercase();
    let styled = ["pp.", "p."]
        .iter()
        .find(|prefix| lower.starts_with(**prefix))
        .copied();
    if let Some(prefix) = styled {
        let rest = text[prefix.len()..].trim();
        return Some(if rest.is_empty() {
            prefix.to_string()
        } else {
            format!("{prefix} {rest}")
        });
    }

    if text
        .chars()
        .next()
        .is_some_and(|character| character.is_ascii_digit())
    {
        return Some(format!("p. {text}"));
    }
    Some(text)
}

fn parse_marker_inner(inner: &str) -> Option<ParsedMarker> {
    let (key, locator) = match inner.split_once(',') {
        Some((key, rest)) => (key.trim_end(), Some(rest.trim())),
        None => (inner.trim_end(), None),
    };
    if key.is_empty() {
        return None;
    }
    if key
        .chars()
        .any(|character| character.is_whitespace() || matches!(character, '[' | ']' | '@'))
    {
        return None;
    }

    Some(ParsedMarker {
        cite_key: key.to_string(),
        locator: normalize_locator(locator),
    })
}

/// Every marker in `body`, in reading order. Mirrors `refsFromNoteBody`'s
/// marker scan; unknown keys are resolved by the caller against `sources`.
pub fn parse_markers(body: &str) -> Vec<ParsedMarker> {
    let bytes = body.as_bytes();
    let mut markers = Vec::new();
    let mut index = 0usize;

    while index + 2 < bytes.len() {
        if bytes[index] == b'[' && bytes[index + 1] == b'@' {
            if let Some(relative_end) = body[index + 2..].find(']') {
                let end = index + 2 + relative_end;
                if let Some(marker) = parse_marker_inner(&body[index + 2..end]) {
                    markers.push(marker);
                }
                index = end + 1;
                continue;
            }
        }
        index += 1;
    }
    markers
}

fn note_exists(connection: &Connection, note_id: &str) -> Result<bool, DbError> {
    let found: Option<String> = connection
        .query_row(
            "SELECT id FROM notes WHERE id = :id AND deleted_at IS NULL",
            named_params! { ":id": note_id },
            |row| row.get(0),
        )
        .optional()?;
    Ok(found.is_some())
}

fn source_id_for_key(connection: &Connection, cite_key: &str) -> Result<Option<String>, DbError> {
    let id = connection
        .query_row(
            "SELECT id FROM sources WHERE cite_key = :cite_key AND deleted_at IS NULL LIMIT 1",
            named_params! { ":cite_key": cite_key },
            |row| row.get(0),
        )
        .optional()?;
    Ok(id)
}

fn upsert_key(source_id: &str, locator: Option<&str>) -> String {
    format!("{source_id}\u{1f}{}", locator.unwrap_or(""))
}

fn fetch_note_ref(
    connection: &Connection,
    note_id: &str,
    source_id: &str,
    locator: Option<&str>,
) -> Result<Option<NoteRefRow>, DbError> {
    let row = connection
        .query_row(
            &format!(
                "SELECT {NOTE_REF_COLUMNS}
                   FROM note_refs
                  WHERE note_id = :note_id
                    AND source_id = :source_id
                    AND locator IS :locator
                  LIMIT 1"
            ),
            named_params! {
                ":note_id": note_id,
                ":source_id": source_id,
                ":locator": locator,
            },
            row_from_row,
        )
        .optional()?;
    Ok(row)
}

/// Every ref of one note, oldest first.
pub fn list_note_refs(connection: &Connection, note_id: &str) -> Result<Vec<NoteRefRow>, DbError> {
    let mut statement = connection.prepare(&format!(
        "SELECT {NOTE_REF_COLUMNS}
           FROM note_refs
          WHERE note_id = :note_id
          ORDER BY created_at, id"
    ))?;
    let refs = statement
        .query_map(named_params! { ":note_id": note_id }, row_from_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(refs)
}

/// One ref by id, or `None` when the row is gone.
pub fn get_note_ref(connection: &Connection, id: &str) -> Result<Option<NoteRefRow>, DbError> {
    let row = connection
        .query_row(
            &format!("SELECT {NOTE_REF_COLUMNS} FROM note_refs WHERE id = :id"),
            named_params! { ":id": id },
            row_from_row,
        )
        .optional()?;
    Ok(row)
}

/// Removes every ref of one note and returns how many rows were deleted.
pub fn delete_note_refs_for_note(connection: &Connection, note_id: &str) -> Result<usize, DbError> {
    let deleted = connection.execute(
        "DELETE FROM note_refs WHERE note_id = :note_id",
        named_params! { ":note_id": note_id },
    )?;
    Ok(deleted)
}

/// Replaces a note's refs with the ones its body currently cites.
///
/// `cite_keys` is the renderer's known-key list: when non-empty, markers whose
/// key is not in it are skipped (mirroring `refsFromNoteBody`). Rows are
/// upserted on `(source_id, locator)`; an existing row keeps a richer quote, so
/// a passage saved by the picker survives the next autosave. Rows no longer
/// cited are deleted.
pub fn note_refs_sync(
    connection: &Connection,
    note_id: &str,
    body: &str,
    cite_keys: &[String],
) -> Result<Vec<NoteRefRow>, NoteRefError> {
    let transaction = connection.unchecked_transaction()?;

    if !note_exists(&transaction, note_id)? {
        return Err(NoteRefError::NotFound(note_id.to_string()));
    }

    let allowed: Option<HashSet<&str>> = if cite_keys.is_empty() {
        None
    } else {
        Some(cite_keys.iter().map(String::as_str).collect())
    };

    let mut desired: Vec<(String, String, Option<String>)> = Vec::new();
    let mut seen = HashSet::new();
    for marker in parse_markers(body) {
        if let Some(allowed) = &allowed {
            if !allowed.contains(marker.cite_key.as_str()) {
                continue;
            }
        }
        let Some(source_id) = source_id_for_key(&transaction, &marker.cite_key)? else {
            continue;
        };
        let key = upsert_key(&source_id, marker.locator.as_deref());
        if !seen.insert(key) {
            continue;
        }
        desired.push((source_id, marker.cite_key, marker.locator));
    }

    let mut existing: HashMap<String, String> = HashMap::new();
    {
        let mut statement = transaction
            .prepare("SELECT id, source_id, locator FROM note_refs WHERE note_id = :note_id")?;
        let rows = statement
            .query_map(named_params! { ":note_id": note_id }, |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        for (id, source_id, locator) in rows {
            existing.insert(upsert_key(&source_id, locator.as_deref()), id);
        }
    }

    for (source_id, cite_key, locator) in &desired {
        let key = upsert_key(source_id, locator.as_deref());
        match existing.remove(&key) {
            Some(id) => {
                // Keep a quote the picker saved; a plain marker only fills a gap.
                transaction.execute(
                    "UPDATE note_refs
                        SET cite_key = :cite_key,
                            quote = COALESCE(quote, :quote)
                      WHERE id = :id",
                    named_params! {
                        ":cite_key": cite_key,
                        ":quote": locator,
                        ":id": id,
                    },
                )?;
            }
            None => {
                let id = Uuid::now_v7().to_string();
                transaction.execute(
                    "INSERT INTO note_refs
                         (id, note_id, source_id, cite_key, locator, quote, page)
                     VALUES
                         (:id, :note_id, :source_id, :cite_key, :locator, :quote, NULL)",
                    named_params! {
                        ":id": id,
                        ":note_id": note_id,
                        ":source_id": source_id,
                        ":cite_key": cite_key,
                        ":locator": locator,
                        ":quote": locator,
                    },
                )?;
            }
        }
    }

    for id in existing.values() {
        transaction.execute(
            "DELETE FROM note_refs WHERE id = :id",
            named_params! { ":id": id },
        )?;
    }

    transaction.commit()?;
    Ok(list_note_refs(connection, note_id)?)
}

/// Persists one passage citation the picker saved.
///
/// The row is deliberately unresolved: `page` and `anchor_id` are null and the
/// quote is whatever the renderer had (today the locator, until M3-01 supplies
/// selected text). The renderer resolves it on open; see the module docs.
pub fn save_passage_ref(
    connection: &Connection,
    note_id: &str,
    source_id: &str,
    quote: &str,
    locator: Option<&str>,
    _prefix: Option<&str>,
    _suffix: Option<&str>,
) -> Result<NoteRefRow, NoteRefError> {
    let transaction = connection.unchecked_transaction()?;

    if !note_exists(&transaction, note_id)? {
        return Err(NoteRefError::NotFound(note_id.to_string()));
    }

    let locator = normalize_locator(locator);
    let cite_key: String = transaction
        .query_row(
            "SELECT cite_key FROM sources WHERE id = :id AND deleted_at IS NULL",
            named_params! { ":id": source_id },
            |row| row.get(0),
        )
        .optional()?
        .ok_or_else(|| NoteRefError::SourceNotFound(source_id.to_string()))?;

    let existing = fetch_note_ref(&transaction, note_id, source_id, locator.as_deref())?;
    let id = match existing {
        Some(row) => {
            transaction.execute(
                "UPDATE note_refs SET quote = :quote, cite_key = :cite_key WHERE id = :id",
                named_params! {
                    ":quote": quote,
                    ":cite_key": cite_key,
                    ":id": row.id,
                },
            )?;
            row.id
        }
        None => {
            let id = Uuid::now_v7().to_string();
            transaction.execute(
                "INSERT INTO note_refs
                     (id, note_id, source_id, cite_key, locator, quote, page)
                 VALUES
                     (:id, :note_id, :source_id, :cite_key, :locator, :quote, NULL)",
                named_params! {
                    ":id": id,
                    ":note_id": note_id,
                    ":source_id": source_id,
                    ":cite_key": cite_key,
                    ":locator": locator,
                    ":quote": quote,
                },
            )?;
            id
        }
    };

    transaction.commit()?;

    get_note_ref(connection, &id)?.ok_or_else(|| {
        NoteRefError::Db(DbError::Config(
            "the saved note reference disappeared".to_string(),
        ))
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

    fn insert_source(db: &Db, id: &str, cite_key: &str) {
        db.with_connection(|connection| {
            connection.execute(
                "INSERT INTO sources (id, csl_json, cite_key, title)
                 VALUES (?1, ?2, ?3, ?4)",
                params![id, r#"{"id":"x"}"#, cite_key, "A paper"],
            )?;
            Ok(())
        })
        .expect("the source row should insert");
    }

    fn insert_note(db: &Db, id: &str) {
        db.with_connection(|connection| {
            connection.execute(
                "INSERT INTO notes (id, title, body_md) VALUES (?1, ?2, ?3)",
                params![id, "Note", ""],
            )?;
            Ok(())
        })
        .expect("the note row should insert");
    }

    fn sync(db: &Db, note_id: &str, body: &str, keys: &[&str]) -> Vec<NoteRefRow> {
        let keys = keys
            .iter()
            .map(|key| (*key).to_string())
            .collect::<Vec<_>>();
        db.with_connection(|connection| Ok(note_refs_sync(connection, note_id, body, &keys)))
            .expect("the connection should be available")
            .expect("the sync should succeed")
    }

    #[test]
    fn parses_markers_locators_and_skips_malformed_text() {
        let cases: &[(&str, Vec<ParsedMarker>)] = &[
            (
                "plain [@a]",
                vec![ParsedMarker {
                    cite_key: "a".to_string(),
                    locator: None,
                }],
            ),
            (
                "cited [@b, p. 12] and again",
                vec![ParsedMarker {
                    cite_key: "b".to_string(),
                    locator: Some("p. 12".to_string()),
                }],
            ),
            (
                "[@c, 12]",
                vec![ParsedMarker {
                    cite_key: "c".to_string(),
                    locator: Some("p. 12".to_string()),
                }],
            ),
            (
                "[@d, pp. 12-14]",
                vec![ParsedMarker {
                    cite_key: "d".to_string(),
                    locator: Some("pp. 12-14".to_string()),
                }],
            ),
            ("[@]", vec![]),
            ("[@ key]", vec![]),
            ("[@a", vec![]),
            (
                "[@a, ]",
                vec![ParsedMarker {
                    cite_key: "a".to_string(),
                    locator: None,
                }],
            ),
        ];

        for (body, expected) in cases {
            assert_eq!(&parse_markers(body), expected, "body {body:?}");
        }
    }

    #[test]
    fn sync_replaces_refs_from_the_body_and_skips_unknown_keys() {
        let (_temp, db) = open("note-refs-sync");
        insert_source(&db, "src-1", "okafor2024sparse");
        insert_source(&db, "src-2", "vaswani2017attention");
        insert_note(&db, "note-1");

        let refs = sync(
            &db,
            "note-1",
            "# Note\n\nPlain [@okafor2024sparse] and passage [@vaswani2017attention, p. 4].",
            &["okafor2024sparse", "vaswani2017attention"],
        );

        assert_eq!(refs.len(), 2);
        assert_eq!(refs[0].source_id, "src-1");
        assert_eq!(refs[0].locator, None);
        assert_eq!(refs[1].source_id, "src-2");
        assert_eq!(refs[1].locator.as_deref(), Some("p. 4"));
        assert_eq!(refs[1].quote.as_deref(), Some("p. 4"));

        let refs = sync(
            &db,
            "note-1",
            "Only [@okafor2024sparse].",
            &["okafor2024sparse"],
        );
        assert_eq!(refs.len(), 1);
        assert_eq!(refs[0].source_id, "src-1");
    }

    #[test]
    fn repeated_markers_do_not_duplicate_a_row() {
        let (_temp, db) = open("note-refs-dedupe");
        insert_source(&db, "src-1", "okafor2024sparse");
        insert_note(&db, "note-1");

        let refs = sync(
            &db,
            "note-1",
            "[@okafor2024sparse, p. 4] then [@okafor2024sparse, p. 4] again.",
            &["okafor2024sparse"],
        );

        assert_eq!(refs.len(), 1);
        assert_eq!(refs[0].locator.as_deref(), Some("p. 4"));
    }

    #[test]
    fn a_picker_quote_survives_the_next_sync() {
        let (_temp, db) = open("note-refs-quote");
        insert_source(&db, "src-1", "okafor2024sparse");
        insert_note(&db, "note-1");

        let saved = db
            .with_connection(|connection| {
                Ok(save_passage_ref(
                    connection,
                    "note-1",
                    "src-1",
                    "Routing is stable.",
                    Some("p. 4"),
                    None,
                    None,
                ))
            })
            .expect("the connection should be available")
            .expect("the save should succeed");
        assert_eq!(saved.quote.as_deref(), Some("Routing is stable."));
        assert_eq!(saved.page, None);
        assert_eq!(saved.anchor_id, None);

        let refs = sync(
            &db,
            "note-1",
            "A passage [@okafor2024sparse, p. 4].",
            &["okafor2024sparse"],
        );

        assert_eq!(refs.len(), 1);
        assert_eq!(refs[0].quote.as_deref(), Some("Routing is stable."));
    }

    #[test]
    fn save_passage_ref_upserts_on_the_same_locator() {
        let (_temp, db) = open("note-refs-passage-upsert");
        insert_source(&db, "src-1", "okafor2024sparse");
        insert_note(&db, "note-1");

        let first = db
            .with_connection(|connection| {
                Ok(save_passage_ref(
                    connection,
                    "note-1",
                    "src-1",
                    "First quote.",
                    Some("p. 4"),
                    None,
                    None,
                ))
            })
            .expect("the connection should be available")
            .expect("the first save should succeed");

        let second = db
            .with_connection(|connection| {
                Ok(save_passage_ref(
                    connection,
                    "note-1",
                    "src-1",
                    "Second quote.",
                    Some("p. 4"),
                    None,
                    None,
                ))
            })
            .expect("the connection should be available")
            .expect("the second save should succeed");

        assert_eq!(first.id, second.id);
        assert_eq!(second.quote.as_deref(), Some("Second quote."));
        let refs = db
            .with_connection(|connection| list_note_refs(connection, "note-1"))
            .expect("the list should succeed");
        assert_eq!(refs.len(), 1);
    }

    #[test]
    fn deleting_a_note_refs_removes_them_all() {
        let (_temp, db) = open("note-refs-delete");
        insert_source(&db, "src-1", "okafor2024sparse");
        insert_note(&db, "note-1");
        sync(&db, "note-1", "[@okafor2024sparse]", &["okafor2024sparse"]);

        let deleted = db
            .with_connection(|connection| delete_note_refs_for_note(connection, "note-1"))
            .expect("the delete should succeed");
        assert_eq!(deleted, 1);
        assert!(db
            .with_connection(|connection| list_note_refs(connection, "note-1"))
            .expect("the list should succeed")
            .is_empty());
    }

    #[test]
    fn reports_a_missing_note() {
        let (_temp, db) = open("note-refs-missing");

        let outcome = db
            .with_connection(|connection| Ok(note_refs_sync(connection, "missing", "", &[])))
            .expect("the connection should be available");
        assert!(matches!(outcome, Err(NoteRefError::NotFound(ref id)) if id == "missing"));
    }
}
