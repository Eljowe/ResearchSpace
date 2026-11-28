//! Brief persistence commands (TASKS M2-08/M2-09).
//!
//! `brief_save` writes the brief row and every claim anchor in one database
//! transaction, replacing the source's previous brief-owned anchors first.
//! `brief_get` serves the cache lookup (exact key triple) and the reader's
//! "reopen the last brief" load; `briefs_list` lists stored briefs.
//!
//! Payloads and results are mirrored by the `brief*` schemas in
//! `src/services/contracts.ts`. `briefJson` is the serialised `Brief` body;
//! Rust validates it as JSON and stores it in the wrapper documented in
//! `db::briefs`.

use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::State;

use crate::db::anchors::AnchorRect;
use crate::db::briefs::{
    self, BriefCacheKey, BriefRecord, BriefUsage, CoverageStats, MonthUsage, NewBrief,
    NewBriefAnchor,
};
use crate::db::Db;
use crate::error::CommandError;

/// Longest accepted brief body; the schema limits are far below this cap.
pub const BRIEF_JSON_MAX_LENGTH: usize = 5_000_000;
/// Longest accepted anchor quote; mirrors the DDL CHECK.
pub const BRIEF_QUOTE_MAX_LENGTH: usize = 500;
/// Hard cap on rectangles per anchor; mirrors `ANCHOR_RECTS_MAX`.
pub const ANCHOR_RECTS_MAX: usize = 2_000;
/// Locating methods the resolver can store.
const BRIEF_METHODS: &[&str] = &["exact", "fuzzy", "context", "orphan"];

/// One anchor row of the saved brief; mirrors `briefAnchorSchema`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BriefAnchorInput {
    pub claim_id: String,
    pub section_id: String,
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
}

/// Coverage counts; mirrors `coverageStatsSchema`.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverageInput {
    pub resolved_claims: i64,
    pub total_claims: i64,
    pub coverage: f64,
    pub exact_quotes: i64,
    pub fuzzy_quotes: i64,
    pub orphan_quotes: i64,
}

/// Token usage; mirrors `briefUsageSchema`.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageInput {
    pub input_tokens: i64,
    pub output_tokens: i64,
}

/// `brief_save` / `brief_get` result; mirrors `briefResultSchema`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct BriefResult {
    pub brief: BriefRecord,
}

/// `brief_get` result: `null` when no stored brief matches.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct BriefGetResult {
    pub brief: Option<BriefRecord>,
}

/// `briefs_list` result, newest first.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct BriefsListResult {
    pub briefs: Vec<BriefRecord>,
}

fn validate_id(field: &str, id: &str) -> Result<(), CommandError> {
    if id.trim().is_empty() {
        return Err(
            CommandError::validation("An id is required.").with_details(json!({ "field": field }))
        );
    }
    Ok(())
}

fn validate_brief_anchor(anchor: &BriefAnchorInput) -> Result<(), CommandError> {
    validate_id("anchors.claimId", &anchor.claim_id)?;
    if anchor.quote.trim().is_empty() || anchor.quote.chars().count() > BRIEF_QUOTE_MAX_LENGTH {
        return Err(CommandError::validation(format!(
            "A brief anchor quote is required and limited to {BRIEF_QUOTE_MAX_LENGTH} characters."
        ))
        .with_details(json!({ "field": "anchors.quote", "max": BRIEF_QUOTE_MAX_LENGTH })));
    }
    if !BRIEF_METHODS.contains(&anchor.method.as_str()) {
        return Err(CommandError::validation(format!(
            "The method \"{}\" is not supported.",
            anchor.method
        ))
        .with_details(json!({ "field": "anchors.method", "allowed": BRIEF_METHODS })));
    }
    if anchor.quote_index < 0 {
        return Err(
            CommandError::validation("A quote index cannot be negative.")
                .with_details(json!({ "field": "anchors.quoteIndex" })),
        );
    }
    if let Some(page) = anchor.page {
        if page < 1 {
            return Err(CommandError::validation("An anchor page is 1-based.")
                .with_details(json!({ "field": "anchors.page" })));
        }
    }
    if anchor.method == "orphan" && anchor.page.is_some() {
        return Err(CommandError::validation("An orphan anchor has no page.")
            .with_details(json!({ "field": "anchors.page" })));
    }
    if !anchor.confidence.is_finite() || !(0.0..=1.0).contains(&anchor.confidence) {
        return Err(
            CommandError::validation("Anchor confidence must be between 0 and 1.")
                .with_details(json!({ "field": "anchors.confidence" })),
        );
    }
    if anchor.rects.len() > ANCHOR_RECTS_MAX {
        return Err(CommandError::validation(format!(
            "An anchor is limited to {ANCHOR_RECTS_MAX} rectangles."
        ))
        .with_details(json!({ "field": "anchors.rects", "max": ANCHOR_RECTS_MAX })));
    }
    for rect in &anchor.rects {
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
            .with_details(json!({ "field": "anchors.rects" })));
        }
    }
    Ok(())
}

fn validate_coverage(coverage: &CoverageInput) -> Result<CoverageStats, CommandError> {
    if coverage.total_claims < 0
        || coverage.resolved_claims < 0
        || coverage.resolved_claims > coverage.total_claims
        || coverage.exact_quotes < 0
        || coverage.fuzzy_quotes < 0
        || coverage.orphan_quotes < 0
    {
        return Err(CommandError::validation(
            "Coverage counts must be non-negative and consistent.",
        )
        .with_details(json!({ "field": "coverage" })));
    }
    if !coverage.coverage.is_finite() || !(0.0..=1.0).contains(&coverage.coverage) {
        return Err(
            CommandError::validation("Coverage must be between 0 and 1.")
                .with_details(json!({ "field": "coverage.coverage" })),
        );
    }

    Ok(CoverageStats {
        resolved_claims: coverage.resolved_claims,
        total_claims: coverage.total_claims,
        coverage: coverage.coverage,
        exact_quotes: coverage.exact_quotes,
        fuzzy_quotes: coverage.fuzzy_quotes,
        orphan_quotes: coverage.orphan_quotes,
    })
}

fn database_error(error: crate::db::DbError) -> CommandError {
    CommandError::internal("The briefs database could not complete the request.")
        .with_details(json!({ "reason": error.to_string() }))
}

/// Persists one brief and its anchored quotes in a single transaction.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn brief_save(
    db: State<'_, Db>,
    source_id: String,
    content_hash: String,
    prompt_version: String,
    model: String,
    provider: Option<String>,
    brief_json: String,
    anchors: Vec<BriefAnchorInput>,
    coverage: CoverageInput,
    usage: UsageInput,
    attempts: i64,
    created_at: String,
) -> Result<BriefResult, CommandError> {
    validate_id("sourceId", &source_id)?;
    validate_id("contentHash", &content_hash)?;
    validate_id("promptVersion", &prompt_version)?;
    validate_id("model", &model)?;
    if let Some(provider) = provider.as_deref() {
        validate_id("provider", provider)?;
    }
    validate_id("createdAt", &created_at)?;
    if brief_json.trim().is_empty() || brief_json.len() > BRIEF_JSON_MAX_LENGTH {
        return Err(CommandError::validation(format!(
            "The brief body is required and limited to {BRIEF_JSON_MAX_LENGTH} bytes."
        ))
        .with_details(json!({ "field": "briefJson", "max": BRIEF_JSON_MAX_LENGTH })));
    }
    if attempts < 1 {
        return Err(
            CommandError::validation("A stored brief records at least one attempt.")
                .with_details(json!({ "field": "attempts" })),
        );
    }
    if usage.input_tokens < 0 || usage.output_tokens < 0 {
        return Err(CommandError::validation("Token counts cannot be negative.")
            .with_details(json!({ "field": "usage" })));
    }
    let coverage = validate_coverage(&coverage)?;
    for anchor in &anchors {
        validate_brief_anchor(anchor)?;
    }

    let stored = db
        .with_connection(|connection| {
            let new_anchors: Vec<NewBriefAnchor<'_>> = anchors
                .iter()
                .map(|anchor| NewBriefAnchor {
                    claim_id: &anchor.claim_id,
                    quote_index: anchor.quote_index,
                    quote: &anchor.quote,
                    page: anchor.page,
                    rects: &anchor.rects,
                    prefix: &anchor.prefix,
                    suffix: &anchor.suffix,
                    char_start: anchor.char_start,
                    char_end: anchor.char_end,
                    method: &anchor.method,
                    confidence: anchor.confidence,
                })
                .collect();

            briefs::save_brief(
                connection,
                &NewBrief {
                    source_id: &source_id,
                    content_hash: &content_hash,
                    prompt_version: &prompt_version,
                    model: &model,
                    provider: provider.as_deref(),
                    brief_json: &brief_json,
                    usage: BriefUsage {
                        input_tokens: usage.input_tokens,
                        output_tokens: usage.output_tokens,
                    },
                    attempts,
                    coverage,
                    created_at: Some(&created_at),
                },
                &new_anchors,
            )
        })
        .map_err(database_error)?;

    Ok(BriefResult { brief: stored })
}

/// Latest stored brief for a source, or the one matching the cache triple.
#[tauri::command]
pub fn brief_get(
    db: State<'_, Db>,
    source_id: String,
    content_hash: Option<String>,
    prompt_version: Option<String>,
    model: Option<String>,
) -> Result<BriefGetResult, CommandError> {
    validate_id("sourceId", &source_id)?;

    let key = match (&content_hash, &prompt_version, &model) {
        (Some(content_hash), Some(prompt_version), Some(model)) => {
            validate_id("contentHash", content_hash)?;
            validate_id("promptVersion", prompt_version)?;
            validate_id("model", model)?;
            Some(BriefCacheKey {
                content_hash,
                prompt_version,
                model,
            })
        }
        (None, None, None) => None,
        _ => {
            return Err(CommandError::validation(
                "A cache lookup needs contentHash, promptVersion and model together.",
            )
            .with_details(json!({ "field": "contentHash" })))
        }
    };

    let brief = db
        .with_connection(|connection| briefs::get_brief(connection, &source_id, key))
        .map_err(database_error)?;

    Ok(BriefGetResult { brief })
}

/// Stored briefs, newest first; optionally one source's.
#[tauri::command]
pub fn briefs_list(
    db: State<'_, Db>,
    source_id: Option<String>,
) -> Result<BriefsListResult, CommandError> {
    if let Some(source_id) = source_id.as_deref() {
        validate_id("sourceId", source_id)?;
    }

    let briefs = db
        .with_connection(|connection| briefs::list_briefs(connection, source_id.as_deref()))
        .map_err(database_error)?;

    Ok(BriefsListResult { briefs })
}

/// Usage of stored briefs in the current UTC month, by model.
///
/// The aggregation reads `briefs.tokens_in` / `briefs.tokens_out`, written by
/// `brief_save`; rows with both counters at zero are skipped. See
/// `db::briefs::usage_for_month` for the source and ordering.
#[tauri::command]
pub fn brief_usage_month(db: State<'_, Db>) -> Result<MonthUsage, CommandError> {
    db.with_connection(briefs::current_month_usage)
        .map_err(database_error)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::ErrorCode;

    fn anchor() -> BriefAnchorInput {
        BriefAnchorInput {
            claim_id: "c1".to_string(),
            section_id: "s1".to_string(),
            quote_index: 0,
            quote: "Routing is stable across seeds".to_string(),
            page: Some(2),
            rects: vec![AnchorRect {
                page: 2,
                x: 72.0,
                y: 100.0,
                w: 220.0,
                h: 12.0,
            }],
            prefix: "we show that ".to_string(),
            suffix: " today".to_string(),
            char_start: Some(10),
            char_end: Some(39),
            method: "exact".to_string(),
            confidence: 1.0,
        }
    }

    fn coverage() -> CoverageInput {
        CoverageInput {
            resolved_claims: 1,
            total_claims: 1,
            coverage: 1.0,
            exact_quotes: 1,
            fuzzy_quotes: 0,
            orphan_quotes: 0,
        }
    }

    #[test]
    fn accepts_a_grounded_anchor_and_an_orphan() {
        assert!(validate_brief_anchor(&anchor()).is_ok());

        let mut orphan = anchor();
        orphan.method = "orphan".to_string();
        orphan.page = None;
        orphan.rects.clear();
        orphan.char_start = None;
        orphan.char_end = None;
        orphan.confidence = 0.0;
        assert!(validate_brief_anchor(&orphan).is_ok());
    }

    #[test]
    fn rejects_an_orphan_with_a_page_and_unknown_methods() {
        let mut orphan = anchor();
        orphan.method = "orphan".to_string();
        assert_eq!(
            validate_brief_anchor(&orphan)
                .expect_err("an orphan cannot carry a page")
                .code,
            ErrorCode::Validation
        );

        let mut unknown = anchor();
        unknown.method = "guess".to_string();
        assert_eq!(
            validate_brief_anchor(&unknown)
                .expect_err("unknown methods are rejected")
                .code,
            ErrorCode::Validation
        );
    }

    #[test]
    fn rejects_inconsistent_coverage() {
        let mut bad = coverage();
        bad.resolved_claims = 2;
        assert_eq!(
            validate_coverage(&bad)
                .expect_err("resolved cannot exceed total")
                .code,
            ErrorCode::Validation
        );

        let mut bad = coverage();
        bad.coverage = 1.5;
        assert_eq!(
            validate_coverage(&bad)
                .expect_err("coverage is a ratio")
                .code,
            ErrorCode::Validation
        );
    }

    #[test]
    fn rejects_empty_ids_and_bodies() {
        assert_eq!(
            validate_id("sourceId", "  ")
                .expect_err("an empty id is rejected")
                .code,
            ErrorCode::Validation
        );
    }
}
