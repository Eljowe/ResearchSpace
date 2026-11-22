//! Note-reference and backlink commands (TASKS M3-05, M3-06, M3-08).
//!
//! Thin adapters over `db::note_refs` and `db::backlinks`: validate ids and
//! lengths, run one database call, and map failures to `CommandError`. The
//! payloads and results are mirrored by the `noteRef*` and `backlink*` schemas
//! in `src/services/contracts.ts`; the typed clients live in
//! `src/services/noteRefs.ts`.

use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::State;

use crate::commands::annotations::validate_anchor_geometry;
use crate::commands::notes::NOTE_BODY_MAX_LENGTH;
use crate::db::anchors::AnchorRect;
use crate::db::backlinks::{self, BacklinkRow};
use crate::db::note_refs::{self, NewPassageAnchor, NoteRefError, NoteRefRow};
use crate::db::{Db, DbError};
use crate::error::CommandError;

/// Longest accepted passage quote. The anchors table caps its own quotes at
/// 400; keeping the note-side row inside the same bound avoids a quote that can
/// never be anchored. Mirrored by `NOTE_REF_QUOTE_MAX_LENGTH`.
pub const NOTE_REF_QUOTE_MAX_LENGTH: usize = 400;

/// Longest accepted quote context on each side; mirrors the DDL CHECK bound
/// used by `commands::annotations`.
const ANCHOR_CONTEXT_MAX_LENGTH: usize = 400;

/// The resolved selection a passage save attaches to its ref.
///
/// Mirrors `anchorSelectionSchema` in `src/services/contracts.ts` minus the
/// quote and context, which already travel as the passage's own arguments. The
/// reader resolves it with `src/lib/anchor/fromSelection.ts`; a save without one
/// stays pending.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PassageAnchorInput {
    pub page: i64,
    pub rects: Vec<AnchorRect>,
    pub char_start: i64,
    pub char_end: i64,
    pub method: String,
    pub confidence: f64,
}

/// `note_refs_sync` / `note_refs_list` result; mirrors `noteRefsListResultSchema`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct NoteRefsListResult {
    pub refs: Vec<NoteRefRow>,
}

/// `note_refs_get` / `passage_ref_save` result; mirrors `noteRefResultSchema`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct NoteRefResult {
    pub note_ref: NoteRefRow,
}

/// `backlinks_for_source` result; mirrors `backlinksForSourceResultSchema`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct BacklinksResult {
    pub backlinks: Vec<BacklinkRow>,
}

fn validate_id(field: &str, id: &str) -> Result<(), CommandError> {
    if id.trim().is_empty() {
        return Err(
            CommandError::validation("An id is required.").with_details(json!({ "field": field }))
        );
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

fn validate_quote(quote: &str) -> Result<(), CommandError> {
    if quote.trim().is_empty() {
        return Err(CommandError::validation("A passage quote is required.")
            .with_details(json!({ "field": "quote" })));
    }
    if quote.chars().count() > NOTE_REF_QUOTE_MAX_LENGTH {
        return Err(CommandError::validation(format!(
            "A passage quote is limited to {NOTE_REF_QUOTE_MAX_LENGTH} characters."
        ))
        .with_details(json!({ "field": "quote", "max": NOTE_REF_QUOTE_MAX_LENGTH })));
    }
    Ok(())
}

fn validate_context(field: &str, context: Option<&str>) -> Result<(), CommandError> {
    if context.is_some_and(|text| text.chars().count() > ANCHOR_CONTEXT_MAX_LENGTH) {
        return Err(CommandError::validation(format!(
            "Passage context is limited to {ANCHOR_CONTEXT_MAX_LENGTH} characters per side."
        ))
        .with_details(json!({ "field": field })));
    }
    Ok(())
}

/// Checks the resolved selection before it reaches the database.
fn validate_passage_anchor(anchor: &PassageAnchorInput) -> Result<(), CommandError> {
    validate_anchor_geometry(
        anchor.page,
        &anchor.rects,
        &anchor.method,
        anchor.confidence,
        anchor.char_start,
        anchor.char_end,
    )
}

fn database_error(error: DbError) -> CommandError {
    CommandError::internal("The notes database could not complete the request.")
        .with_details(json!({ "reason": error.to_string() }))
}

fn note_ref_error(error: NoteRefError) -> CommandError {
    match error {
        NoteRefError::NotFound(id) => CommandError::not_found(format!("No note with id {id}.")),
        NoteRefError::SourceNotFound(id) => {
            CommandError::not_found(format!("No source with id {id}."))
        }
        NoteRefError::Db(source) => database_error(source),
    }
}

/// Replaces a note's refs from the markers its body currently cites.
#[tauri::command]
pub fn note_refs_sync(
    db: State<'_, Db>,
    note_id: String,
    body: String,
    cite_keys: Vec<String>,
) -> Result<NoteRefsListResult, CommandError> {
    validate_id("noteId", &note_id)?;
    validate_body(&body)?;

    let refs = db
        .with_connection(|connection| {
            Ok(note_refs::note_refs_sync(
                connection, &note_id, &body, &cite_keys,
            ))
        })
        .map_err(database_error)?
        .map_err(note_ref_error)?;

    Ok(NoteRefsListResult { refs })
}

/// Every ref of one note, oldest first.
#[tauri::command]
pub fn note_refs_list(
    db: State<'_, Db>,
    note_id: String,
) -> Result<NoteRefsListResult, CommandError> {
    validate_id("noteId", &note_id)?;

    let refs = db
        .with_connection(|connection| note_refs::list_note_refs(connection, &note_id))
        .map_err(database_error)?;

    Ok(NoteRefsListResult { refs })
}

/// One ref by id; the reader's `?ref=` deep link resolves it to its note.
#[tauri::command]
pub fn note_refs_get(db: State<'_, Db>, id: String) -> Result<NoteRefResult, CommandError> {
    validate_id("id", &id)?;

    let note_ref = db
        .with_connection(|connection| note_refs::get_note_ref(connection, &id))
        .map_err(database_error)?
        .ok_or_else(|| CommandError::not_found(format!("No note reference with id {id}.")))?;

    Ok(NoteRefResult { note_ref })
}

/// Saves one passage citation, with the anchor the reader resolved if any.
///
/// With an `anchor` the ref and its `anchors` row are written in one
/// transaction and linked through `note_refs.anchor_id`, so the reader can jump
/// to the passage. Without one the row stays pending by design: a typed
/// `[@key, p. 12]` marker has no selected text, and the reader says so instead
/// of inventing a jump.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn passage_ref_save(
    db: State<'_, Db>,
    note_id: String,
    source_id: String,
    quote: String,
    locator: Option<String>,
    prefix: Option<String>,
    suffix: Option<String>,
    anchor: Option<PassageAnchorInput>,
) -> Result<NoteRefResult, CommandError> {
    validate_id("noteId", &note_id)?;
    validate_id("sourceId", &source_id)?;
    validate_quote(&quote)?;
    validate_context("prefix", prefix.as_deref())?;
    validate_context("suffix", suffix.as_deref())?;
    if let Some(anchor) = anchor.as_ref() {
        validate_passage_anchor(anchor)?;
    }

    let new_anchor = anchor.as_ref().map(|anchor| NewPassageAnchor {
        page: anchor.page,
        rects: &anchor.rects,
        char_start: anchor.char_start,
        char_end: anchor.char_end,
        method: &anchor.method,
        confidence: anchor.confidence,
    });

    let note_ref = db
        .with_connection(|connection| {
            Ok(note_refs::save_passage_ref(
                connection,
                &note_id,
                &source_id,
                &quote,
                locator.as_deref(),
                prefix.as_deref(),
                suffix.as_deref(),
                new_anchor.as_ref(),
            ))
        })
        .map_err(database_error)?
        .map_err(note_ref_error)?;

    Ok(NoteRefResult { note_ref })
}

/// Notes that reference one paper, newest first.
#[tauri::command]
pub fn backlinks_for_source(
    db: State<'_, Db>,
    source_id: String,
) -> Result<BacklinksResult, CommandError> {
    validate_id("sourceId", &source_id)?;

    let backlinks = db
        .with_connection(|connection| backlinks::backlinks_for_source(connection, &source_id))
        .map_err(database_error)?;

    Ok(BacklinksResult { backlinks })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::ErrorCode;

    #[test]
    fn maps_a_missing_note_to_not_found() {
        let error = note_ref_error(NoteRefError::NotFound("note-1".to_string()));
        assert_eq!(error.code, ErrorCode::NotFound);
        assert_eq!(error.message, "No note with id note-1.");
    }

    #[test]
    fn maps_a_missing_source_to_not_found() {
        let error = note_ref_error(NoteRefError::SourceNotFound("src-1".to_string()));
        assert_eq!(error.code, ErrorCode::NotFound);
        assert_eq!(error.message, "No source with id src-1.");
    }

    #[test]
    fn rejects_blank_ids_with_the_field() {
        let error = validate_id("noteId", "  ").expect_err("a blank id must be rejected");
        assert_eq!(error.code, ErrorCode::Validation);
        assert_eq!(error.details, Some(json!({ "field": "noteId" })));
    }

    #[test]
    fn rejects_an_over_long_body_and_quote() {
        let body = "b".repeat(NOTE_BODY_MAX_LENGTH + 1);
        assert_eq!(
            validate_body(&body)
                .expect_err("a long body must be rejected")
                .code,
            ErrorCode::Validation
        );

        let quote = "q".repeat(NOTE_REF_QUOTE_MAX_LENGTH + 1);
        assert_eq!(
            validate_quote(&quote)
                .expect_err("a long quote must be rejected")
                .code,
            ErrorCode::Validation
        );

        assert!(validate_quote("p. 12").is_ok());
    }

    fn anchor() -> PassageAnchorInput {
        PassageAnchorInput {
            page: 2,
            rects: vec![AnchorRect {
                page: 2,
                x: 72.0,
                y: 100.0,
                w: 220.0,
                h: 12.0,
            }],
            char_start: 10,
            char_end: 28,
            method: "exact".to_string(),
            confidence: 1.0,
        }
    }

    #[test]
    fn accepts_a_resolved_passage_anchor() {
        for method in ["exact", "fuzzy", "context"] {
            let mut anchor = anchor();
            anchor.method = method.to_string();
            assert!(validate_passage_anchor(&anchor).is_ok(), "method {method}");
        }
        assert!(validate_context("prefix", Some("we show that ")).is_ok());
        assert!(validate_context("suffix", None).is_ok());
    }

    #[test]
    fn rejects_invalid_passage_anchor_rects_and_ranges() {
        let mut bad_page = anchor();
        bad_page.page = 0;
        assert_eq!(
            validate_passage_anchor(&bad_page)
                .expect_err("page 0 is rejected")
                .code,
            ErrorCode::Validation
        );

        let mut bad_rect_page = anchor();
        bad_rect_page.rects[0].page = 0;
        assert_eq!(
            validate_passage_anchor(&bad_rect_page)
                .expect_err("a rect without a page is rejected")
                .code,
            ErrorCode::Validation
        );

        let mut bad_rect = anchor();
        bad_rect.rects[0].w = -1.0;
        assert_eq!(
            validate_passage_anchor(&bad_rect)
                .expect_err("a negative width is rejected")
                .code,
            ErrorCode::Validation
        );

        let mut bad_range = anchor();
        bad_range.char_end = bad_range.char_start;
        assert_eq!(
            validate_passage_anchor(&bad_range)
                .expect_err("an empty range is rejected")
                .code,
            ErrorCode::Validation
        );

        let mut bad_start = anchor();
        bad_start.char_start = -1;
        assert_eq!(
            validate_passage_anchor(&bad_start)
                .expect_err("a negative start is rejected")
                .code,
            ErrorCode::Validation
        );

        let mut bad_confidence = anchor();
        bad_confidence.confidence = 1.5;
        assert_eq!(
            validate_passage_anchor(&bad_confidence)
                .expect_err("confidence outside 0..1 is rejected")
                .code,
            ErrorCode::Validation
        );

        let mut nan_confidence = anchor();
        nan_confidence.confidence = f64::NAN;
        assert_eq!(
            validate_passage_anchor(&nan_confidence)
                .expect_err("NaN confidence is rejected")
                .code,
            ErrorCode::Validation
        );

        let mut orphan = anchor();
        orphan.method = "orphan".to_string();
        assert_eq!(
            validate_passage_anchor(&orphan)
                .expect_err("a passage cannot start orphaned")
                .code,
            ErrorCode::Validation
        );

        let mut manual = anchor();
        manual.method = "manual".to_string();
        assert_eq!(
            validate_passage_anchor(&manual)
                .expect_err("unknown methods are rejected")
                .code,
            ErrorCode::Validation
        );
    }

    #[test]
    fn rejects_over_long_passage_context() {
        let context = "c".repeat(ANCHOR_CONTEXT_MAX_LENGTH + 1);
        assert_eq!(
            validate_context("prefix", Some(&context))
                .expect_err("long prefix must be rejected")
                .code,
            ErrorCode::Validation
        );
        assert_eq!(
            validate_context("suffix", Some(&context))
                .expect_err("long suffix must be rejected")
                .code,
            ErrorCode::Validation
        );
    }
}
