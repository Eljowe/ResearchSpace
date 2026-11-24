//! Annotation commands (TASKS M3-01, M3-02).
//!
//! Thin adapters over `db::annotations`: validate the resolved anchor and the
//! style, run one database call, and map failures to `CommandError`. Payloads
//! and results are mirrored by the `annotation*` and `anchor*` schemas in
//! `src/services/contracts.ts`; the typed clients live in
//! `src/services/annotations.ts`.
//!
//! Creation takes the resolved anchor fields rather than a pre-made anchor id:
//! the annotation and its anchor are written in one transaction, so a failure
//! can never leave half a highlight behind.

use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::State;

use crate::db::anchors::AnchorRect;
use crate::db::annotations::{
    self, AnchorGeometryUpdate, AnnotationError, AnnotationRow, NewAnnotation,
};
use crate::db::Db;
use crate::error::CommandError;

/// Longest accepted annotation quote; mirrors the DDL CHECK on `anchors.quote`.
pub const ANNOTATION_QUOTE_MAX_LENGTH: usize = 400;
/// Longest accepted annotation body; mirrors `ANNOTATION_BODY_MAX_LENGTH`.
pub const ANNOTATION_BODY_MAX_LENGTH: usize = 10_000;
/// Hard cap on rectangles per anchor; mirrors `ANCHOR_RECTS_MAX`.
pub const ANCHOR_RECTS_MAX: usize = 2_000;
/// Longest accepted quote context on each side.
const ANCHOR_CONTEXT_MAX_LENGTH: usize = 400;

const ANNOTATION_COLORS: &[&str] = &["yellow", "green", "blue", "pink", "purple"];
const ANNOTATION_KINDS: &[&str] = &["highlight", "underline", "strike", "note"];
/// An annotation never starts as an orphan: it exists only from a resolved
/// selection, so the three locating methods are the only accepted values.
const ANNOTATION_METHODS: &[&str] = &["exact", "fuzzy", "context"];
/// A re-extraction re-finds a quote exactly or from its context; `fuzzy` is a
/// first-resolution outcome and an orphan is sent as a null anchor instead.
const REANCHOR_METHODS: &[&str] = &["exact", "context"];

/// `annotation_create` anchor payload; mirrors `anchorSelectionSchema`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnchorInput {
    pub quote: String,
    pub prefix: String,
    pub suffix: String,
    pub page: i64,
    pub rects: Vec<AnchorRect>,
    pub method: String,
    pub confidence: f64,
    pub char_start: i64,
    pub char_end: i64,
}

/// `annotation_reanchor` anchor payload; mirrors `annotationReanchorGeometrySchema`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReanchorGeometry {
    pub page: i64,
    pub rects: Vec<AnchorRect>,
    pub char_start: i64,
    pub char_end: i64,
    pub prefix: String,
    pub suffix: String,
    pub method: String,
    pub confidence: f64,
}

/// `annotations_list` result; mirrors `annotationsListResultSchema`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AnnotationsListResult {
    pub annotations: Vec<AnnotationRow>,
}

/// `annotation_create` / `annotation_update` result; mirrors `annotationResultSchema`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AnnotationResult {
    pub annotation: AnnotationRow,
}

/// `annotation_delete` result; mirrors `annotationDeleteResultSchema`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct AnnotationDeleteResult {
    pub id: String,
}

fn validate_id(field: &str, id: &str) -> Result<(), CommandError> {
    if id.trim().is_empty() {
        return Err(
            CommandError::validation("An id is required.").with_details(json!({ "field": field }))
        );
    }
    Ok(())
}

fn validate_choice(field: &str, value: &str, allowed: &[&str]) -> Result<(), CommandError> {
    if !allowed.contains(&value) {
        return Err(
            CommandError::validation(format!("The {field} \"{value}\" is not supported."))
                .with_details(json!({ "field": field, "allowed": allowed })),
        );
    }
    Ok(())
}

fn validate_color(color: &str) -> Result<(), CommandError> {
    validate_choice("color", color, ANNOTATION_COLORS)
}

fn validate_kind(kind: &str) -> Result<(), CommandError> {
    validate_choice("kind", kind, ANNOTATION_KINDS)
}

fn validate_method(method: &str) -> Result<(), CommandError> {
    validate_choice("method", method, ANNOTATION_METHODS)
}

fn validate_body(body: Option<&str>) -> Result<(), CommandError> {
    if let Some(body) = body {
        let length = body.chars().count();
        if length > ANNOTATION_BODY_MAX_LENGTH {
            return Err(CommandError::validation(format!(
                "An annotation body is limited to {ANNOTATION_BODY_MAX_LENGTH} characters."
            ))
            .with_details(json!({ "field": "body", "max": ANNOTATION_BODY_MAX_LENGTH })));
        }
    }
    Ok(())
}

/// Checks the resolved geometry every anchor writer shares: a 1-based page, a
/// locating method, a non-empty range, confidence in 0..1 and finite rects.
///
/// Shared with `commands::note_refs`, where a passage citation attaches the
/// anchor the reader resolved from a text selection.
pub(crate) fn validate_anchor_geometry(
    page: i64,
    rects: &[AnchorRect],
    method: &str,
    confidence: f64,
    char_start: i64,
    char_end: i64,
) -> Result<(), CommandError> {
    if page < 1 {
        return Err(CommandError::validation("An anchor needs a 1-based page.")
            .with_details(json!({ "field": "anchor.page" })));
    }
    validate_method(method)?;

    if char_start < 0 || char_end <= char_start {
        return Err(CommandError::validation(
            "The anchor range must be a non-empty, non-negative span.",
        )
        .with_details(json!({ "field": "anchor.charStart" })));
    }
    if !confidence.is_finite() || !(0.0..=1.0).contains(&confidence) {
        return Err(
            CommandError::validation("Anchor confidence must be between 0 and 1.")
                .with_details(json!({ "field": "anchor.confidence" })),
        );
    }
    if rects.len() > ANCHOR_RECTS_MAX {
        return Err(CommandError::validation(format!(
            "An anchor is limited to {ANCHOR_RECTS_MAX} rectangles."
        ))
        .with_details(json!({ "field": "anchor.rects", "max": ANCHOR_RECTS_MAX })));
    }
    for rect in rects {
        if rect.page < 1
            || !rect.x.is_finite()
            || !rect.y.is_finite()
            || !rect.w.is_finite()
            || !rect.h.is_finite()
            || rect.w < 0.0
            || rect.h < 0.0
        {
            return Err(CommandError::validation(
                "Every anchor rectangle needs a page and a finite, non-negative box.",
            )
            .with_details(json!({ "field": "anchor.rects" })));
        }
    }

    Ok(())
}

fn validate_anchor(anchor: &AnchorInput) -> Result<(), CommandError> {
    let quote = anchor.quote.trim();
    if quote.is_empty() {
        return Err(CommandError::validation("An anchor quote is required.")
            .with_details(json!({ "field": "anchor.quote" })));
    }
    if quote.chars().count() > ANNOTATION_QUOTE_MAX_LENGTH {
        return Err(CommandError::validation(format!(
            "An anchor quote is limited to {ANNOTATION_QUOTE_MAX_LENGTH} characters."
        ))
        .with_details(json!({ "field": "anchor.quote", "max": ANNOTATION_QUOTE_MAX_LENGTH })));
    }
    if anchor.prefix.chars().count() > ANCHOR_CONTEXT_MAX_LENGTH
        || anchor.suffix.chars().count() > ANCHOR_CONTEXT_MAX_LENGTH
    {
        return Err(CommandError::validation(format!(
            "Anchor context is limited to {ANCHOR_CONTEXT_MAX_LENGTH} characters per side."
        ))
        .with_details(json!({ "field": "anchor.prefix" })));
    }

    validate_anchor_geometry(
        anchor.page,
        &anchor.rects,
        &anchor.method,
        anchor.confidence,
        anchor.char_start,
        anchor.char_end,
    )
}

/// Checks the geometry a re-extraction resolved: the shared anchor rules, then
/// the two methods this path may store.
fn validate_reanchor(anchor: &ReanchorGeometry) -> Result<(), CommandError> {
    if anchor.prefix.chars().count() > ANCHOR_CONTEXT_MAX_LENGTH
        || anchor.suffix.chars().count() > ANCHOR_CONTEXT_MAX_LENGTH
    {
        return Err(CommandError::validation(format!(
            "Anchor context is limited to {ANCHOR_CONTEXT_MAX_LENGTH} characters per side."
        ))
        .with_details(json!({ "field": "anchor.prefix" })));
    }

    validate_anchor_geometry(
        anchor.page,
        &anchor.rects,
        &anchor.method,
        anchor.confidence,
        anchor.char_start,
        anchor.char_end,
    )?;
    validate_choice("method", &anchor.method, REANCHOR_METHODS)
}

fn database_error(error: crate::db::DbError) -> CommandError {
    CommandError::internal("The annotations database could not complete the request.")
        .with_details(json!({ "reason": error.to_string() }))
}

fn annotation_error(error: AnnotationError) -> CommandError {
    match error {
        AnnotationError::NotFound(id) => {
            CommandError::not_found(format!("No annotation with id {id}."))
        }
        AnnotationError::AnchorMissing(id) => {
            CommandError::validation(format!("Annotation {id} has no anchor to re-anchor."))
        }
        AnnotationError::SourceNotFound(id) => {
            CommandError::not_found(format!("No source with id {id}."))
        }
        AnnotationError::Db(source) => database_error(source),
    }
}

/// Stores one resolved selection (anchor plus annotation) in one transaction.
#[tauri::command]
pub fn annotation_create(
    db: State<'_, Db>,
    source_id: String,
    anchor: AnchorInput,
    kind: String,
    color: String,
    body: Option<String>,
) -> Result<AnnotationResult, CommandError> {
    validate_id("sourceId", &source_id)?;
    validate_kind(&kind)?;
    validate_color(&color)?;
    validate_body(body.as_deref())?;
    validate_anchor(&anchor)?;

    let body_md = body.as_deref().filter(|text| !text.trim().is_empty());
    let annotation = db
        .with_connection(|connection| {
            Ok(annotations::create_annotation(
                connection,
                &NewAnnotation {
                    source_id: &source_id,
                    kind: &kind,
                    color: &color,
                    body_md,
                    quote: &anchor.quote,
                    prefix: &anchor.prefix,
                    suffix: &anchor.suffix,
                    page: anchor.page,
                    rects: &anchor.rects,
                    method: &anchor.method,
                    confidence: anchor.confidence,
                    char_start: anchor.char_start,
                    char_end: anchor.char_end,
                },
            ))
        })
        .map_err(database_error)?
        .map_err(annotation_error)?;

    Ok(AnnotationResult { annotation })
}

/// Every live annotation of one paper, page then position order.
#[tauri::command]
pub fn annotations_list(
    db: State<'_, Db>,
    source_id: String,
) -> Result<AnnotationsListResult, CommandError> {
    validate_id("sourceId", &source_id)?;

    let annotations = db
        .with_connection(|connection| annotations::list_annotations(connection, &source_id))
        .map_err(database_error)?;

    Ok(AnnotationsListResult { annotations })
}

/// Updates the colour and/or Markdown body; omitted fields keep their value.
#[tauri::command]
pub fn annotation_update(
    db: State<'_, Db>,
    id: String,
    color: Option<String>,
    body: Option<String>,
) -> Result<AnnotationResult, CommandError> {
    validate_id("id", &id)?;
    if let Some(color) = color.as_deref() {
        validate_color(color)?;
    }
    validate_body(body.as_deref())?;

    let annotation = db
        .with_connection(|connection| {
            Ok(annotations::update_annotation(
                connection,
                &id,
                color.as_deref(),
                body.as_deref(),
            ))
        })
        .map_err(database_error)?
        .map_err(annotation_error)?;

    Ok(AnnotationResult { annotation })
}

/// Moves one annotation and its anchor to re-found geometry, or orphans it.
///
/// `anchor: null` marks the anchor an orphan: the quote, context and offsets are
/// kept, but the page, rects and confidence are cleared and `orphanedAt` is
/// stamped, so the claim stays visible with "Locate manually". The annotation
/// keeps its own page and rects as the last known spot.
#[tauri::command]
pub fn annotation_reanchor(
    db: State<'_, Db>,
    id: String,
    anchor: Option<ReanchorGeometry>,
) -> Result<AnnotationResult, CommandError> {
    validate_id("id", &id)?;
    if let Some(anchor) = anchor.as_ref() {
        validate_reanchor(anchor)?;
    }

    let annotation = db
        .with_connection(|connection| {
            Ok(annotations::reanchor_annotation(
                connection,
                &id,
                anchor
                    .as_ref()
                    .map(|anchor| AnchorGeometryUpdate {
                        page: anchor.page,
                        rects: &anchor.rects,
                        char_start: anchor.char_start,
                        char_end: anchor.char_end,
                        prefix: &anchor.prefix,
                        suffix: &anchor.suffix,
                        method: &anchor.method,
                        confidence: anchor.confidence,
                    })
                    .as_ref(),
            ))
        })
        .map_err(database_error)?
        .map_err(annotation_error)?;

    Ok(AnnotationResult { annotation })
}

/// Hard-deletes one annotation; the renderer defers this call for its undo.
#[tauri::command]
pub fn annotation_delete(
    db: State<'_, Db>,
    id: String,
) -> Result<AnnotationDeleteResult, CommandError> {
    validate_id("id", &id)?;

    db.with_connection(|connection| Ok(annotations::delete_annotation(connection, &id)))
        .map_err(database_error)?
        .map_err(annotation_error)?;

    Ok(AnnotationDeleteResult { id })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::ErrorCode;

    fn anchor() -> AnchorInput {
        AnchorInput {
            quote: "Routing is stable.".to_string(),
            prefix: "we show that ".to_string(),
            suffix: " across seeds".to_string(),
            page: 2,
            rects: vec![AnchorRect {
                page: 2,
                x: 72.0,
                y: 100.0,
                w: 220.0,
                h: 12.0,
            }],
            method: "exact".to_string(),
            confidence: 1.0,
            char_start: 10,
            char_end: 28,
        }
    }

    fn reanchor_geometry() -> ReanchorGeometry {
        ReanchorGeometry {
            page: 3,
            rects: vec![AnchorRect {
                page: 3,
                x: 72.0,
                y: 140.0,
                w: 220.0,
                h: 12.0,
            }],
            char_start: 120,
            char_end: 138,
            prefix: "we show that ".to_string(),
            suffix: " across seeds".to_string(),
            method: "exact".to_string(),
            confidence: 1.0,
        }
    }

    #[test]
    fn accepts_the_supported_styles_and_locating_methods() {
        for color in ANNOTATION_COLORS {
            assert!(validate_color(color).is_ok(), "colour {color}");
        }
        for kind in ANNOTATION_KINDS {
            assert!(validate_kind(kind).is_ok(), "kind {kind}");
        }
        for method in ANNOTATION_METHODS {
            assert!(validate_method(method).is_ok(), "method {method}");
        }
    }

    #[test]
    fn rejects_orphan_creation_and_unknown_styles() {
        assert_eq!(
            validate_method("orphan")
                .expect_err("an annotation cannot start orphaned")
                .code,
            ErrorCode::Validation
        );
        assert_eq!(
            validate_color("chartreuse")
                .expect_err("unknown colours are rejected")
                .code,
            ErrorCode::Validation
        );
        assert_eq!(
            validate_kind("scribble")
                .expect_err("unknown kinds are rejected")
                .code,
            ErrorCode::Validation
        );
    }

    #[test]
    fn accepts_a_valid_anchor() {
        assert!(validate_anchor(&anchor()).is_ok());
    }

    #[test]
    fn rejects_invalid_anchor_ranges_rects_and_confidence() {
        let mut empty_quote = anchor();
        empty_quote.quote = "   ".to_string();
        assert_eq!(
            validate_anchor(&empty_quote)
                .expect_err("a blank quote is rejected")
                .code,
            ErrorCode::Validation
        );

        let mut bad_range = anchor();
        bad_range.char_end = bad_range.char_start;
        assert_eq!(
            validate_anchor(&bad_range)
                .expect_err("an empty range is rejected")
                .code,
            ErrorCode::Validation
        );

        let mut bad_rect = anchor();
        bad_rect.rects[0].w = -1.0;
        assert_eq!(
            validate_anchor(&bad_rect)
                .expect_err("a negative width is rejected")
                .code,
            ErrorCode::Validation
        );

        let mut bad_confidence = anchor();
        bad_confidence.confidence = 1.5;
        assert_eq!(
            validate_anchor(&bad_confidence)
                .expect_err("confidence outside 0..1 is rejected")
                .code,
            ErrorCode::Validation
        );
    }

    #[test]
    fn accepts_reanchor_geometry_but_only_the_two_reanchor_methods() {
        assert!(validate_reanchor(&reanchor_geometry()).is_ok());

        for method in ["fuzzy", "orphan", "manual"] {
            let mut geometry = reanchor_geometry();
            geometry.method = method.to_string();
            assert_eq!(
                validate_reanchor(&geometry)
                    .expect_err("a re-anchor cannot store this method")
                    .code,
                ErrorCode::Validation,
                "method {method}"
            );
        }

        let mut bad_range = reanchor_geometry();
        bad_range.char_end = bad_range.char_start;
        assert_eq!(
            validate_reanchor(&bad_range)
                .expect_err("an empty range is rejected")
                .code,
            ErrorCode::Validation
        );

        let mut long_context = reanchor_geometry();
        long_context.prefix = "x".repeat(ANCHOR_CONTEXT_MAX_LENGTH + 1);
        assert_eq!(
            validate_reanchor(&long_context)
                .expect_err("context over the cap is rejected")
                .code,
            ErrorCode::Validation
        );
    }

    #[test]
    fn maps_missing_rows_to_not_found() {
        assert_eq!(
            annotation_error(AnnotationError::NotFound("ann-1".to_string())).code,
            ErrorCode::NotFound
        );
        assert_eq!(
            annotation_error(AnnotationError::AnchorMissing("ann-1".to_string())).code,
            ErrorCode::Validation
        );
        assert_eq!(
            annotation_error(AnnotationError::SourceNotFound("src-1".to_string())).code,
            ErrorCode::NotFound
        );
    }
}
