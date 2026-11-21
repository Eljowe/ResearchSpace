//! Note commands.
//!
//! Each handler validates its arguments, delegates to `db::notes`, and maps
//! failures to `CommandError`: a bad length or empty id is `E_VALIDATION`, a
//! missing or deleted id is `E_NOT_FOUND`, and a database failure is
//! `E_INTERNAL`. The payload and result schemas live in
//! `src/services/contracts.ts`; the typed client is `src/services/notes.ts`.

use serde::Serialize;
use serde_json::json;
use tauri::State;

use crate::db::notes::{self, NoteError, NoteRow};
use crate::db::{Db, DbError};
use crate::error::CommandError;

/// Longest accepted note title. Mirrored by `NOTE_TITLE_MAX_LENGTH` in
/// `src/services/contracts.ts`.
pub const NOTE_TITLE_MAX_LENGTH: usize = 500;

/// Longest accepted Markdown body. Mirrored by `NOTE_BODY_MAX_LENGTH` in
/// `src/services/contracts.ts`.
pub const NOTE_BODY_MAX_LENGTH: usize = 1_000_000;

/// `notes_list` result; mirrors `notesListResultSchema`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct NotesListResult {
    pub notes: Vec<NoteRow>,
}

/// `notes_get` / `notes_create` / `notes_update` result; mirrors
/// `notesGetResultSchema` and its siblings.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct NoteResult {
    pub note: NoteRow,
}

/// `notes_delete` result: the id that was soft-deleted.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct NotesDeleteResult {
    pub id: String,
}

fn validate_id(id: &str) -> Result<(), CommandError> {
    if id.trim().is_empty() {
        return Err(CommandError::validation("A note id is required.")
            .with_details(json!({ "field": "id" })));
    }
    Ok(())
}

fn validate_title(title: &str) -> Result<(), CommandError> {
    if title.chars().count() > NOTE_TITLE_MAX_LENGTH {
        return Err(CommandError::validation(format!(
            "A note title is limited to {NOTE_TITLE_MAX_LENGTH} characters."
        ))
        .with_details(json!({ "field": "title", "max": NOTE_TITLE_MAX_LENGTH })));
    }
    Ok(())
}

fn validate_body(body: &str) -> Result<(), CommandError> {
    if body.chars().count() > NOTE_BODY_MAX_LENGTH {
        return Err(CommandError::validation(format!(
            "A note body is limited to {NOTE_BODY_MAX_LENGTH} characters."
        ))
        .with_details(json!({ "field": "body", "max": NOTE_BODY_MAX_LENGTH })));
    }
    Ok(())
}

fn database_error(error: DbError) -> CommandError {
    CommandError::internal("The notes database could not complete the request.")
        .with_details(json!({ "reason": error.to_string() }))
}

/// Lists every live note, most recently updated first. A `project_id` scopes
/// the list: unfiled notes appear under every project, a set project adds only
/// its own.
#[tauri::command]
pub fn notes_list(
    db: State<'_, Db>,
    project_id: Option<String>,
) -> Result<NotesListResult, CommandError> {
    let project_id = project_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());

    let notes = db
        .with_connection(|connection| notes::list_notes(connection, project_id))
        .map_err(database_error)?;
    Ok(NotesListResult { notes })
}

/// Returns one live note.
#[tauri::command]
pub fn notes_get(db: State<'_, Db>, id: String) -> Result<NoteResult, CommandError> {
    validate_id(&id)?;

    let note = db
        .with_connection(|connection| notes::get_note(connection, &id))
        .map_err(database_error)?
        .ok_or_else(|| CommandError::not_found(format!("No note with id {id}.")))?;

    Ok(NoteResult { note })
}

/// Creates a note. An omitted title or body starts empty, as a new note should.
/// A `project_id` files it under that project; omitted leaves it unfiled.
#[tauri::command]
pub fn notes_create(
    db: State<'_, Db>,
    title: Option<String>,
    body: Option<String>,
    project_id: Option<String>,
) -> Result<NoteResult, CommandError> {
    let title = title.unwrap_or_default();
    let body = body.unwrap_or_default();
    let project_id = project_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    validate_title(&title)?;
    validate_body(&body)?;

    let note = db
        .with_connection(|connection| notes::create_note(connection, &title, &body, project_id))
        .map_err(database_error)?;

    Ok(NoteResult { note })
}

/// Saves the title and body of one note and bumps `updated_at`.
///
/// A `null` title is stored as `''`; the renderer derives a title from the
/// first Markdown heading until the user types one.
#[tauri::command]
pub fn notes_update(
    db: State<'_, Db>,
    id: String,
    title: Option<String>,
    body: String,
) -> Result<NoteResult, CommandError> {
    validate_id(&id)?;
    let title = title.unwrap_or_default();
    validate_title(&title)?;
    validate_body(&body)?;

    let outcome = db
        .with_connection(|connection| Ok(notes::update_note(connection, &id, &title, &body)))
        .map_err(|error| {
            CommandError::internal("The notes database could not complete the request.")
                .with_details(json!({ "reason": error.to_string() }))
        })?;
    let note = outcome.map_err(CommandError::from)?;

    Ok(NoteResult { note })
}

/// Soft-deletes a note; the 5 s undo lives in the renderer.
#[tauri::command]
pub fn notes_delete(db: State<'_, Db>, id: String) -> Result<NotesDeleteResult, CommandError> {
    validate_id(&id)?;

    let outcome = db
        .with_connection(|connection| Ok(notes::delete_note(connection, &id)))
        .map_err(|error| {
            CommandError::internal("The notes database could not complete the request.")
                .with_details(json!({ "reason": error.to_string() }))
        })?;
    outcome.map_err(CommandError::from)?;

    Ok(NotesDeleteResult { id })
}

impl From<NoteError> for CommandError {
    fn from(error: NoteError) -> Self {
        match error {
            NoteError::NotFound(id) => CommandError::not_found(format!("No note with id {id}.")),
            NoteError::Db(source) => {
                CommandError::internal("The notes database could not complete the request.")
                    .with_details(json!({ "reason": source.to_string() }))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::ErrorCode;

    #[test]
    fn maps_a_missing_note_to_not_found() {
        let error = CommandError::from(NoteError::NotFound("note-1".to_string()));

        assert_eq!(error.code, ErrorCode::NotFound);
        assert_eq!(error.message, "No note with id note-1.");
    }

    #[test]
    fn maps_a_database_failure_to_internal_without_paper_text() {
        let error = CommandError::from(NoteError::Db(DbError::Config("disk is full".to_string())));

        assert_eq!(error.code, ErrorCode::Internal);
        assert_eq!(error.details, Some(json!({ "reason": "disk is full" })));
    }

    #[test]
    fn rejects_a_blank_id_with_the_field() {
        let error = validate_id("   ").expect_err("a blank id must be rejected");

        assert_eq!(error.code, ErrorCode::Validation);
        assert_eq!(error.details, Some(json!({ "field": "id" })));
    }

    #[test]
    fn accepts_an_id_at_the_boundary() {
        assert!(validate_id("note-1").is_ok());
    }

    #[test]
    fn rejects_an_over_long_title_and_body() {
        let title = "t".repeat(NOTE_TITLE_MAX_LENGTH + 1);
        let error = validate_title(&title).expect_err("a long title must be rejected");
        assert_eq!(error.code, ErrorCode::Validation);
        assert_eq!(
            error.details,
            Some(json!({ "field": "title", "max": NOTE_TITLE_MAX_LENGTH }))
        );
        assert!(validate_title(&"t".repeat(NOTE_TITLE_MAX_LENGTH)).is_ok());

        let body = "b".repeat(NOTE_BODY_MAX_LENGTH + 1);
        let error = validate_body(&body).expect_err("a long body must be rejected");
        assert_eq!(error.code, ErrorCode::Validation);
        assert_eq!(
            error.details,
            Some(json!({ "field": "body", "max": NOTE_BODY_MAX_LENGTH }))
        );
        assert!(validate_body(&"b".repeat(NOTE_BODY_MAX_LENGTH)).is_ok());
    }

    #[test]
    fn counts_characters_not_bytes_for_the_title_limit() {
        // Two-byte characters must not shrink the accepted title length.
        let title = "é".repeat(NOTE_TITLE_MAX_LENGTH);
        assert!(validate_title(&title).is_ok());
    }
}
