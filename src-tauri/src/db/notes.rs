//! Row access for `notes`.
//!
//! `body_md` is the only body column: the Markdown source and its rendered
//! preview are derived in the renderer (`src/lib/markdown.ts`), so nothing
//! cached here can drift from the text the user sees.
//!
//! Notes are soft-deleted (`deleted_at`) per `docs/DATA-MODEL.md` section 6;
//! every read filters deleted rows out, and a delete keeps `note_refs` and
//! board nodes until the purge job runs.

use rusqlite::{named_params, Connection, OptionalExtension};
use serde::Serialize;
use thiserror::Error;
use uuid::Uuid;

use super::DbError;

/// One live `notes` row, serialised to the renderer.
///
/// Mirrors `noteSchema` in `src/services/contracts.ts`. `title` is returned as
/// stored (the column defaults to `''`); the renderer treats a blank title as
/// "Untitled note".
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteRow {
    pub id: String,
    pub title: String,
    pub body: String,
    pub updated_at: String,
}

/// Failures from a note write. A missing or deleted id is `NotFound`; anything
/// else is a database failure.
#[derive(Debug, Error)]
pub enum NoteError {
    #[error("no note with id {0}")]
    NotFound(String),
    #[error(transparent)]
    Db(#[from] DbError),
}

impl From<rusqlite::Error> for NoteError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Db(DbError::from(error))
    }
}

/// The `notes` columns the renderer reads, with `body_md` aliased to `body`.
const NOTE_COLUMNS: &str = "id, title, body_md, updated_at";

fn note_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<NoteRow> {
    Ok(NoteRow {
        id: row.get(0)?,
        title: row.get(1)?,
        body: row.get(2)?,
        updated_at: row.get(3)?,
    })
}

/// All live notes, most recently updated first.
///
/// `id DESC` breaks ties: `updated_at` has millisecond precision, and a stable
/// order keeps the list from jumping when two notes share a timestamp.
pub fn list_notes(connection: &Connection) -> Result<Vec<NoteRow>, DbError> {
    let mut statement = connection.prepare(&format!(
        "SELECT {NOTE_COLUMNS}
           FROM notes
          WHERE deleted_at IS NULL
          ORDER BY updated_at DESC, id DESC"
    ))?;
    let notes = statement
        .query_map([], note_from_row)?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(notes)
}

/// One live note, or `None` when no such id exists or it is soft-deleted.
pub fn get_note(connection: &Connection, id: &str) -> Result<Option<NoteRow>, DbError> {
    let note = connection
        .query_row(
            &format!("SELECT {NOTE_COLUMNS} FROM notes WHERE id = :id AND deleted_at IS NULL"),
            named_params! { ":id": id },
            note_from_row,
        )
        .optional()?;
    Ok(note)
}

/// Inserts a note with a fresh UUIDv7 id and one timestamp for both columns.
pub fn create_note(connection: &Connection, title: &str, body: &str) -> Result<NoteRow, DbError> {
    let id = Uuid::now_v7().to_string();
    let timestamp: String =
        connection.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |row| {
            row.get(0)
        })?;

    connection.execute(
        "INSERT INTO notes (id, title, body_md, created_at, updated_at)
         VALUES (:id, :title, :body_md, :created_at, :updated_at)",
        named_params! {
            ":id": id,
            ":title": title,
            ":body_md": body,
            ":created_at": timestamp,
            ":updated_at": timestamp,
        },
    )?;

    Ok(NoteRow {
        id,
        title: title.to_string(),
        body: body.to_string(),
        updated_at: timestamp,
    })
}

/// Writes `title` and `body_md` and bumps `updated_at`, in one transaction.
///
/// `updated_at` always moves forward: it is ordered by the notes list, and two
/// autosaves can land in the same millisecond. When SQLite's clock has not
/// advanced, the previous value plus one millisecond is used instead.
pub fn update_note(
    connection: &Connection,
    id: &str,
    title: &str,
    body: &str,
) -> Result<NoteRow, NoteError> {
    let transaction = connection.unchecked_transaction()?;

    let changed = transaction.execute(
        "UPDATE notes
            SET title = :title,
                body_md = :body_md,
                updated_at = CASE
                    WHEN strftime('%Y-%m-%dT%H:%M:%fZ','now') > updated_at
                      THEN strftime('%Y-%m-%dT%H:%M:%fZ','now')
                    ELSE strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '+0.001 seconds')
                END
          WHERE id = :id AND deleted_at IS NULL",
        named_params! {
            ":title": title,
            ":body_md": body,
            ":id": id,
        },
    )?;

    if changed == 0 {
        return Err(NoteError::NotFound(id.to_string()));
    }

    let row = transaction
        .query_row(
            &format!("SELECT {NOTE_COLUMNS} FROM notes WHERE id = :id"),
            named_params! { ":id": id },
            note_from_row,
        )
        .optional()?
        .ok_or_else(|| NoteError::NotFound(id.to_string()))?;

    transaction.commit()?;
    Ok(row)
}

/// Soft-deletes a note. Already-deleted ids are reported as missing.
pub fn delete_note(connection: &Connection, id: &str) -> Result<(), NoteError> {
    let changed = connection.execute(
        "UPDATE notes
            SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE id = :id AND deleted_at IS NULL",
        named_params! { ":id": id },
    )?;

    if changed == 0 {
        return Err(NoteError::NotFound(id.to_string()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{Db, DB_FILE_NAME};
    use crate::testing::TempDir;

    fn open(prefix: &str) -> (TempDir, Db) {
        let temp = TempDir::new(prefix);
        let db = Db::open(temp.join(DB_FILE_NAME)).expect("the database should open");
        (temp, db)
    }

    fn create(db: &Db, title: &str, body: &str) -> NoteRow {
        db.with_connection(|connection| create_note(connection, title, body))
            .expect("the insert should succeed")
    }

    fn update(db: &Db, id: &str, title: &str, body: &str) -> Result<NoteRow, NoteError> {
        db.with_connection(|connection| Ok(update_note(connection, id, title, body)))
            .expect("the connection should be available")
    }

    fn get(db: &Db, id: &str) -> Option<NoteRow> {
        db.with_connection(|connection| get_note(connection, id))
            .expect("the select should succeed")
    }

    fn list(db: &Db) -> Vec<NoteRow> {
        db.with_connection(list_notes)
            .expect("the list should succeed")
    }

    #[test]
    fn creates_a_uuid_v7_note_that_reads_back_unchanged() {
        let (_temp, db) = open("notes-round-trip");

        let created = create(&db, "Reading log", "# Reading log\n\nNotes here.");
        let parsed = Uuid::parse_str(&created.id).expect("the id should be a UUID");
        assert_eq!(parsed.get_version_num(), 7);
        assert_eq!(created.title, "Reading log");
        assert_eq!(created.body, "# Reading log\n\nNotes here.");
        assert!(!created.updated_at.is_empty());

        let fetched = get(&db, &created.id).expect("the created note should exist");
        assert_eq!(fetched, created);
    }

    #[test]
    fn creates_an_untitled_note_with_empty_strings() {
        let (_temp, db) = open("notes-empty");

        let created = create(&db, "", "");

        assert_eq!(created.title, "");
        assert_eq!(created.body, "");
        assert_eq!(get(&db, &created.id), Some(created));
    }

    #[test]
    fn update_writes_the_fields_and_bumps_updated_at() {
        let (_temp, db) = open("notes-update");

        let created = create(&db, "", "first draft");
        let updated = update(&db, &created.id, "Second draft", "second draft").expect("the update");

        assert_eq!(updated.title, "Second draft");
        assert_eq!(updated.body, "second draft");
        assert!(
            updated.updated_at > created.updated_at,
            "updated_at must move forward: {} -> {}",
            created.updated_at,
            updated.updated_at
        );
        assert_eq!(get(&db, &created.id), Some(updated));
    }

    #[test]
    fn updated_at_advances_even_within_one_millisecond() {
        let (_temp, db) = open("notes-monotonic");

        let mut previous = create(&db, "", "draft");
        for round in 0..5 {
            let body = format!("draft {round}");
            let next = update(&db, &previous.id, "", &body).expect("the update");
            assert!(
                next.updated_at > previous.updated_at,
                "round {round}: {} must sort after {}",
                next.updated_at,
                previous.updated_at
            );
            previous = next;
        }
    }

    #[test]
    fn lists_notes_by_updated_at_descending() {
        let (_temp, db) = open("notes-order");

        let first = create(&db, "First", "one");
        let second = create(&db, "Second", "two");
        let third = create(&db, "Third", "three");

        let ids = list(&db)
            .into_iter()
            .map(|note| note.id)
            .collect::<Vec<_>>();
        assert_eq!(
            ids,
            vec![third.id.clone(), second.id.clone(), first.id.clone()]
        );

        // Touching the oldest note moves it to the front.
        update(&db, &first.id, "First", "one, edited").expect("the update");
        let ids = list(&db)
            .into_iter()
            .map(|note| note.id)
            .collect::<Vec<_>>();
        assert_eq!(ids, vec![first.id, third.id, second.id]);
    }

    #[test]
    fn reports_a_missing_note_cleanly() {
        let (_temp, db) = open("notes-missing");

        assert_eq!(get(&db, "missing"), None);
        assert!(matches!(
            update(&db, "missing", "Title", "Body"),
            Err(NoteError::NotFound(ref id)) if id == "missing"
        ));

        let error = db
            .with_connection(|connection| Ok(delete_note(connection, "missing")))
            .expect("the connection should be available")
            .expect_err("deleting a missing note must fail");
        assert!(matches!(error, NoteError::NotFound(ref id) if id == "missing"));
    }

    #[test]
    fn soft_delete_hides_the_note_from_every_read() {
        let (_temp, db) = open("notes-delete");

        let created = create(&db, "Doomed", "text");
        db.with_connection(|connection| Ok(delete_note(connection, &created.id)))
            .expect("the connection should be available")
            .expect("the delete should succeed");

        assert_eq!(get(&db, &created.id), None);
        assert!(list(&db).is_empty());

        let deleted_at: Option<String> = db
            .with_connection(|connection| {
                Ok(connection.query_row(
                    "SELECT deleted_at FROM notes WHERE id = ?1",
                    [&created.id],
                    |row| row.get(0),
                )?)
            })
            .expect("the row should be readable");
        assert!(deleted_at.is_some(), "the row is kept, only flagged");

        // A second delete is a missing note, not a silent success.
        let again = db
            .with_connection(|connection| Ok(delete_note(connection, &created.id)))
            .expect("the connection should be available");
        assert!(matches!(again, Err(NoteError::NotFound(_))));
    }
}
