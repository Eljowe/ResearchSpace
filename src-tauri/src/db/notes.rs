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
/// `project_id` scopes the list the way the library list is scoped: unfiled
/// notes (`project_id IS NULL`) appear under every project, and a set project
/// adds only the notes filed under it. `None` is every note, the pre-projects
/// behaviour. The filter is a scope, not an authorisation gate, so an archived
/// project's notes stay readable.
///
/// `id DESC` breaks ties: `updated_at` has millisecond precision, and a stable
/// order keeps the list from jumping when two notes share a timestamp.
pub fn list_notes(
    connection: &Connection,
    project_id: Option<&str>,
) -> Result<Vec<NoteRow>, DbError> {
    let mut statement = connection.prepare(&format!(
        "SELECT {NOTE_COLUMNS}
           FROM notes
          WHERE deleted_at IS NULL
            AND (:project_id IS NULL OR project_id IS NULL OR project_id = :project_id)
          ORDER BY updated_at DESC, id DESC"
    ))?;
    let notes = statement
        .query_map(named_params! { ":project_id": project_id }, note_from_row)?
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
/// A `project_id` files the note under that project; `None` leaves it unfiled,
/// visible under every project.
pub fn create_note(
    connection: &Connection,
    title: &str,
    body: &str,
    project_id: Option<&str>,
) -> Result<NoteRow, DbError> {
    let id = Uuid::now_v7().to_string();
    let timestamp: String =
        connection.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |row| {
            row.get(0)
        })?;

    connection.execute(
        "INSERT INTO notes (id, title, body_md, project_id, created_at, updated_at)
         VALUES (:id, :title, :body_md, :project_id, :created_at, :updated_at)",
        named_params! {
            ":id": id,
            ":title": title,
            ":body_md": body,
            ":project_id": project_id,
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
/// `updated_at` always moves strictly past every live note's timestamp: it is
/// ordered by the notes list, and another note may have been written in the
/// millisecond this edit reads, or while the clock was skewed. When SQLite's
/// clock is not past the newest stored value, that value plus one millisecond
/// is used instead, so the edited note is always listed first.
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
                    WHEN strftime('%Y-%m-%dT%H:%M:%fZ','now') > (
                        SELECT MAX(updated_at) FROM notes WHERE deleted_at IS NULL
                    )
                      THEN strftime('%Y-%m-%dT%H:%M:%fZ','now')
                    ELSE strftime(
                        '%Y-%m-%dT%H:%M:%fZ',
                        (SELECT MAX(updated_at) FROM notes WHERE deleted_at IS NULL),
                        '+0.001 seconds'
                    )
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
    use rusqlite::params;

    fn open(prefix: &str) -> (TempDir, Db) {
        let temp = TempDir::new(prefix);
        let db = Db::open(temp.join(DB_FILE_NAME)).expect("the database should open");
        (temp, db)
    }

    fn create(db: &Db, title: &str, body: &str) -> NoteRow {
        db.with_connection(|connection| create_note(connection, title, body, None))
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
        list_scoped(db, None)
    }

    fn list_scoped(db: &Db, project: Option<&str>) -> Vec<NoteRow> {
        db.with_connection(|connection| list_notes(connection, project))
            .expect("the list should succeed")
    }

    fn sorted_ids(notes: &[NoteRow]) -> Vec<String> {
        let mut ids = notes.iter().map(|note| note.id.clone()).collect::<Vec<_>>();
        ids.sort();
        ids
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
    fn editing_a_note_puts_it_first_even_when_the_clock_lags() {
        let (_temp, db) = open("notes-edit-first");

        let edited = create(&db, "Edited", "first draft");
        let other = create(&db, "Other", "second draft");

        for round in 0..20 {
            // A competing timestamp just ahead of the clock: a note written in
            // the millisecond the edit reads, or one written while the system
            // clock stepped backwards. The edit must outrank it either way.
            db.with_connection(|connection| {
                connection.execute(
                    "UPDATE notes
                        SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now','+0.001 seconds')
                      WHERE id = ?1",
                    params![other.id],
                )?;
                Ok(())
            })
            .expect("the competing timestamp should write");
            let competing = get(&db, &other.id).expect("the other note should exist");

            let body = format!("draft {round}");
            let updated = update(&db, &edited.id, "Edited", &body).expect("the update");
            assert!(
                updated.updated_at > competing.updated_at,
                "round {round}: {} must sort after {}",
                updated.updated_at,
                competing.updated_at
            );

            let ids = list(&db)
                .into_iter()
                .map(|note| note.id)
                .collect::<Vec<_>>();
            assert_eq!(
                ids.first(),
                Some(&edited.id),
                "round {round}: the edited note is listed first"
            );
        }
    }

    #[test]
    fn scopes_the_list_to_unfiled_notes_and_the_selected_project() {
        let (_temp, db) = open("notes-project");
        let shared = create(&db, "Shared", "visible everywhere");
        let thesis = create(&db, "Thesis note", "chapter draft");
        let grant = create(&db, "Grant note", "budget");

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
                "UPDATE notes SET project_id = 'prj-1' WHERE id = ?1",
                params![thesis.id],
            )?;
            connection.execute(
                "UPDATE notes SET project_id = 'prj-2' WHERE id = ?1",
                params![grant.id],
            )?;
            Ok(())
        })
        .expect("the project rows should insert");

        // Absent id is the pre-projects behaviour: every live note.
        assert_eq!(list(&db).len(), 3);

        let thesis_ids = sorted_ids(&list_scoped(&db, Some("prj-1")));
        let mut expected = vec![shared.id.clone(), thesis.id.clone()];
        expected.sort();
        assert_eq!(
            thesis_ids, expected,
            "unfiled notes appear under every project"
        );

        // An archived project's notes stay readable: scope is a filter.
        db.with_connection(|connection| {
            connection.execute(
                "UPDATE projects SET archived_at = '2026-11-21T10:00:00.000Z' WHERE id = 'prj-1'",
                [],
            )?;
            Ok(())
        })
        .expect("the archive flag should write");
        assert_eq!(sorted_ids(&list_scoped(&db, Some("prj-1"))), expected);

        // Clearing the scope round-trips the unfiled note back to every project.
        db.with_connection(|connection| {
            connection.execute(
                "UPDATE notes SET project_id = NULL WHERE id = ?1",
                params![thesis.id],
            )?;
            Ok(())
        })
        .expect("the project assignment should clear");
        assert_eq!(list(&db).len(), 3);
        assert_eq!(
            list_scoped(&db, Some("prj-2")).len(),
            3,
            "a cleared note appears under every project"
        );
        assert_eq!(list_scoped(&db, Some("prj-1")).len(), 2);
    }

    #[test]
    fn creates_a_note_under_a_project_and_scopes_it() {
        let (_temp, db) = open("notes-create-project");
        db.with_connection(|connection| {
            connection.execute(
                "INSERT INTO projects (id, name) VALUES ('prj-1', 'Thesis')",
                [],
            )?;
            Ok(())
        })
        .expect("the project row should insert");

        let shared = create(&db, "Shared", "visible everywhere");
        let thesis = db
            .with_connection(|connection| create_note(connection, "Thesis", "draft", Some("prj-1")))
            .expect("the insert should succeed");

        let mut expected = vec![shared.id.clone(), thesis.id.clone()];
        expected.sort();
        assert_eq!(
            sorted_ids(&list_scoped(&db, Some("prj-1"))),
            expected,
            "a filed note appears under its own project"
        );
        assert_eq!(
            sorted_ids(&list_scoped(&db, Some("prj-2"))),
            vec![shared.id.clone()],
            "and not under another"
        );
        assert_eq!(list(&db).len(), 2, "an absent scope shows every note");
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
