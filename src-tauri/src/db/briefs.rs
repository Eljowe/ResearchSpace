//! Row access for `briefs` and their brief-claim anchors (TASKS M2-08/M2-09).
//!
//! The `briefs` DDL (docs/DATA-MODEL.md section 2) predates the renderer's
//! whole-record store: it has cache-identity, status, token and coverage
//! columns, but no column for the brief body, the per-quote anchors or the
//! provider attempt count. This task deliberately adds no migration, so the row
//! keeps every column it has and the remaining renderer fields are stored as one
//! wrapper object in `warnings_json` (`{ brief, coverage, attempts }`). That
//! reuses the only JSON-checked payload column the DDL provides; a later
//! migration should move the wrapper into a dedicated `brief_json` column.
//!
//! Anchors are real `anchors` rows with `owner_kind = 'brief_claim'` and
//! `owner_id = <brief id>:<claim id>`, matching the DDL CHECK and the contracts
//! in `src/services/contracts.ts`. The DDL has no brief-id column on `anchors`,
//! so a save replaces exactly the anchors whose `owner_id` carries the id of the
//! brief row it upserts; another brief of the same source keeps its own, and
//! anchors owned by annotations or note refs are never touched. A claim's
//! section id is not stored on the anchor (it would have to point at a persisted
//! `sections` row); it is derived from the stored brief body on read.

use rusqlite::{named_params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use super::anchors::{self, AnchorRect, NewAnchor};
use super::DbError;

/// Token usage for one stored brief; mirrors `BriefUsage` in the renderer.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BriefUsage {
    pub input_tokens: i64,
    pub output_tokens: i64,
}

/// Token usage per model for one UTC month; mirrors `modelMonthUsageSchema`
/// in `src/services/contracts.ts`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelMonthUsage {
    /// Provider id the month's rows were written with; `None` for a row stored
    /// before the provider column existed.
    pub provider: Option<String>,
    pub model: String,
    pub calls: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
}

/// One UTC month of stored brief usage; mirrors `briefUsageMonthResultSchema`
/// in `src/services/contracts.ts`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MonthUsage {
    /// `YYYY-MM`, UTC.
    pub month: String,
    pub calls: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub models: Vec<ModelMonthUsage>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverageStats {
    pub resolved_claims: i64,
    pub total_claims: i64,
    pub coverage: f64,
    pub exact_quotes: i64,
    pub fuzzy_quotes: i64,
    pub orphan_quotes: i64,
}

/// One brief-owned anchor, in the renderer's `ClaimAnchor` shape.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClaimAnchorRow {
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

/// One stored brief plus its anchors; mirrors `BriefRecord` in
/// `src/lib/db/types.ts` and `briefRecordSchema` in the contracts.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BriefRecord {
    pub id: String,
    pub source_id: String,
    pub content_hash: String,
    pub prompt_version: String,
    pub model: String,
    pub brief: Value,
    pub anchors: Vec<ClaimAnchorRow>,
    pub coverage: CoverageStats,
    pub usage: BriefUsage,
    pub attempts: i64,
    pub created_at: String,
}

/// The cache identity of one brief (ARCHITECTURE section 10).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BriefCacheKey<'a> {
    pub content_hash: &'a str,
    pub prompt_version: &'a str,
    pub model: &'a str,
}

/// The fields an upsert needs. The id and timestamps are generated here.
#[derive(Debug, Clone)]
pub struct NewBrief<'a> {
    pub source_id: &'a str,
    pub content_hash: &'a str,
    pub prompt_version: &'a str,
    pub model: &'a str,
    /// Provider id that produced the latest run; `None` for a legacy save.
    pub provider: Option<&'a str>,
    /// Serialised brief body (the `Brief` object from `lib/brief/schema`).
    pub brief_json: &'a str,
    pub usage: BriefUsage,
    pub attempts: i64,
    pub coverage: CoverageStats,
    pub created_at: Option<&'a str>,
}

/// One anchor to write with a brief. `quote_index` is the index inside its
/// claim; `section_id` is derived on read from the brief body.
#[derive(Debug, Clone)]
pub struct NewBriefAnchor<'a> {
    pub claim_id: &'a str,
    pub quote_index: i64,
    pub quote: &'a str,
    pub page: Option<i64>,
    pub rects: &'a [AnchorRect],
    pub prefix: &'a str,
    pub suffix: &'a str,
    pub char_start: Option<i64>,
    pub char_end: Option<i64>,
    pub method: &'a str,
    pub confidence: f64,
}

/// One `briefs` row without its wrapper parsed.
#[derive(Debug, Clone, PartialEq)]
pub struct BriefRow {
    pub id: String,
    pub source_id: String,
    pub content_hash: String,
    pub prompt_version: String,
    pub model: String,
    pub status: String,
    pub file_path: String,
    pub claim_count: i64,
    pub resolved_count: i64,
    pub grounding_coverage: f64,
    pub tokens_in: i64,
    pub tokens_out: i64,
    pub cost_usd: f64,
    pub warnings_json: String,
    pub error_code: Option<String>,
    pub created_at: String,
    pub finished_at: Option<String>,
}

/// The object stored in `warnings_json` until a migration can add `brief_json`.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct BriefPayload {
    brief: Value,
    coverage: CoverageStats,
    attempts: i64,
}

const BRIEF_COLUMNS: &str = "id, source_id, content_hash, prompt_version, model, status, \
     file_path, claim_count, resolved_count, grounding_coverage, tokens_in, tokens_out, \
     cost_usd, warnings_json, error_code, created_at, finished_at";

/// `anchors.owner_id` is composite: the global `ux_anchors_owner` index is
/// `(owner_kind, owner_id, quote_index)`, and claim ids are only unique inside a
/// brief (`c1`, `c1` in another paper). `<brief id>:<claim id>` keeps the owner
/// unique without a migration; the brief id is a UUID, so the first `:` is the
/// separator even when a regenerated claim id is `<section>:<claim>`.
fn anchor_owner_id(brief_id: &str, claim_id: &str) -> String {
    format!("{brief_id}:{claim_id}")
}

fn claim_id_from_owner<'a>(owner_id: &'a str, brief_id: &str) -> Option<&'a str> {
    owner_id.strip_prefix(brief_id)?.strip_prefix(':')
}

fn brief_row_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<BriefRow> {
    Ok(BriefRow {
        id: row.get(0)?,
        source_id: row.get(1)?,
        content_hash: row.get(2)?,
        prompt_version: row.get(3)?,
        model: row.get(4)?,
        status: row.get(5)?,
        file_path: row.get(6)?,
        claim_count: row.get(7)?,
        resolved_count: row.get(8)?,
        grounding_coverage: row.get(9)?,
        tokens_in: row.get(10)?,
        tokens_out: row.get(11)?,
        cost_usd: row.get(12)?,
        warnings_json: row.get(13)?,
        error_code: row.get(14)?,
        created_at: row.get(15)?,
        finished_at: row.get(16)?,
    })
}

fn now(connection: &Connection) -> Result<String, DbError> {
    let timestamp =
        connection.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |row| {
            row.get(0)
        })?;
    Ok(timestamp)
}

fn payload_json(input: &NewBrief<'_>) -> Result<String, DbError> {
    let brief: Value = serde_json::from_str(input.brief_json)
        .map_err(|error| DbError::Config(format!("the brief body is not valid JSON: {error}")))?;
    let payload = BriefPayload {
        brief,
        coverage: input.coverage,
        attempts: input.attempts,
    };
    serde_json::to_string(&payload).map_err(|error| {
        DbError::Config(format!("the brief payload could not be encoded: {error}"))
    })
}

/// One row by cache identity, or the latest row when no key is given.
pub fn get_brief_row(
    connection: &Connection,
    source_id: &str,
    key: Option<BriefCacheKey<'_>>,
) -> Result<Option<BriefRow>, DbError> {
    let row = match key {
        Some(key) => connection
            .query_row(
                &format!(
                    "SELECT {BRIEF_COLUMNS} FROM briefs
                      WHERE source_id = :source_id AND status = 'ready'
                        AND content_hash = :content_hash
                        AND prompt_version = :prompt_version
                        AND model = :model
                      ORDER BY created_at DESC, id DESC
                      LIMIT 1"
                ),
                named_params! {
                    ":source_id": source_id,
                    ":content_hash": key.content_hash,
                    ":prompt_version": key.prompt_version,
                    ":model": key.model,
                },
                brief_row_from_row,
            )
            .optional()?,
        None => connection
            .query_row(
                &format!(
                    "SELECT {BRIEF_COLUMNS} FROM briefs
                      WHERE source_id = :source_id AND status = 'ready'
                      ORDER BY created_at DESC, id DESC
                      LIMIT 1"
                ),
                named_params! { ":source_id": source_id },
                brief_row_from_row,
            )
            .optional()?,
    };

    Ok(row)
}

/// Inserts or replaces one `briefs` row on `(source_id, content_hash,
/// prompt_version, model)` and returns the stored row.
///
/// The anchor rows are written by [`save_brief`], which wraps this in the
/// transaction the command needs.
pub fn upsert_brief(connection: &Connection, input: &NewBrief<'_>) -> Result<BriefRow, DbError> {
    let id = Uuid::now_v7().to_string();
    let created_at = match input.created_at {
        Some(value) => value.to_string(),
        None => now(connection)?,
    };
    let finished_at = now(connection)?;
    let file_path = format!("sources/{}/brief.json", input.source_id);
    let warnings_json = payload_json(input)?;

    connection.execute(
        "INSERT INTO briefs
             (id, source_id, content_hash, prompt_version, model, provider, status, file_path,
              claim_count, resolved_count, grounding_coverage, tokens_in, tokens_out,
              cost_usd, warnings_json, error_code, created_at, finished_at)
         VALUES
             (:id, :source_id, :content_hash, :prompt_version, :model, :provider, 'ready',
              :file_path, :claim_count, :resolved_count, :grounding_coverage, :tokens_in,
              :tokens_out, 0, :warnings_json, NULL, :created_at, :finished_at)
         ON CONFLICT(source_id, content_hash, prompt_version, model) DO UPDATE SET
             status = 'ready',
             provider = excluded.provider,
             file_path = excluded.file_path,
             claim_count = excluded.claim_count,
             resolved_count = excluded.resolved_count,
             grounding_coverage = excluded.grounding_coverage,
             tokens_in = excluded.tokens_in,
             tokens_out = excluded.tokens_out,
             cost_usd = 0,
             warnings_json = excluded.warnings_json,
             error_code = NULL,
             created_at = excluded.created_at,
             finished_at = excluded.finished_at",
        named_params! {
            ":id": id,
            ":source_id": input.source_id,
            ":content_hash": input.content_hash,
            ":prompt_version": input.prompt_version,
            ":model": input.model,
            ":provider": input.provider,
            ":file_path": file_path,
            ":claim_count": input.coverage.total_claims,
            ":resolved_count": input.coverage.resolved_claims,
            ":grounding_coverage": input.coverage.coverage,
            ":tokens_in": input.usage.input_tokens,
            ":tokens_out": input.usage.output_tokens,
            ":warnings_json": warnings_json,
            ":created_at": created_at,
            ":finished_at": finished_at,
        },
    )?;

    get_brief_row(
        connection,
        input.source_id,
        Some(BriefCacheKey {
            content_hash: input.content_hash,
            prompt_version: input.prompt_version,
            model: input.model,
        }),
    )?
    .ok_or_else(|| DbError::Config("the inserted brief disappeared".to_string()))
}

fn section_for_claim(brief: &Value, claim_id: &str) -> String {
    let sections = brief.get("sections").and_then(Value::as_array);
    let Some(sections) = sections else {
        return String::new();
    };

    for section in sections {
        let section_id = section
            .get("sectionId")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let owns_claim = section
            .get("claims")
            .and_then(Value::as_array)
            .is_some_and(|claims| {
                claims
                    .iter()
                    .any(|claim| claim.get("id").and_then(Value::as_str) == Some(claim_id))
            });
        if owns_claim {
            return section_id.to_string();
        }
    }

    String::new()
}

fn brief_anchors(
    connection: &Connection,
    source_id: &str,
    brief_id: &str,
    brief: &Value,
) -> Result<Vec<ClaimAnchorRow>, DbError> {
    let mut statement = connection.prepare(
        "SELECT owner_id, quote_index, quote, page, rects_json, prefix, suffix,
                char_start, char_end, method, confidence
           FROM anchors
          WHERE source_id = :source_id AND owner_kind = 'brief_claim'
          ORDER BY quote_index, id",
    )?;
    let rows = statement
        .query_map(named_params! { ":source_id": source_id }, |row| {
            let rects_json: String = row.get(4)?;
            let owner_id: String = row.get(0)?;
            Ok((
                owner_id,
                row.get::<_, i64>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, Option<i64>>(3)?,
                rects_json,
                row.get::<_, String>(5)?,
                row.get::<_, String>(6)?,
                row.get::<_, Option<i64>>(7)?,
                row.get::<_, Option<i64>>(8)?,
                row.get::<_, String>(9)?,
                row.get::<_, f64>(10)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;

    rows.into_iter()
        .filter_map(
            |(
                owner_id,
                quote_index,
                quote,
                page,
                rects_json,
                prefix,
                suffix,
                char_start,
                char_end,
                method,
                confidence,
            )| {
                let claim_id = claim_id_from_owner(&owner_id, brief_id)?;
                Some((
                    claim_id.to_string(),
                    quote_index,
                    quote,
                    page,
                    rects_json,
                    prefix,
                    suffix,
                    char_start,
                    char_end,
                    method,
                    confidence,
                ))
            },
        )
        .map(
            |(
                claim_id,
                quote_index,
                quote,
                page,
                rects_json,
                prefix,
                suffix,
                char_start,
                char_end,
                method,
                confidence,
            )| {
                let rects = serde_json::from_str(&rects_json).map_err(|error| {
                    DbError::Config(format!("a brief anchor has invalid rects_json: {error}"))
                })?;
                Ok(ClaimAnchorRow {
                    section_id: section_for_claim(brief, &claim_id),
                    claim_id,
                    quote_index,
                    quote,
                    page,
                    rects,
                    prefix,
                    suffix,
                    char_start,
                    char_end,
                    method,
                    confidence,
                })
            },
        )
        .collect()
}

fn record_from_row(connection: &Connection, row: BriefRow) -> Result<Option<BriefRecord>, DbError> {
    let Ok(payload) = serde_json::from_str::<BriefPayload>(&row.warnings_json) else {
        // Rows written before this store existed (or by a job that has no body
        // yet) carry no recoverable brief; they are skipped rather than failing
        // the read.
        return Ok(None);
    };

    let anchors = brief_anchors(connection, &row.source_id, &row.id, &payload.brief)?;
    Ok(Some(BriefRecord {
        id: row.id,
        source_id: row.source_id,
        content_hash: row.content_hash,
        prompt_version: row.prompt_version,
        model: row.model,
        brief: payload.brief,
        anchors,
        coverage: payload.coverage,
        usage: BriefUsage {
            input_tokens: row.tokens_in,
            output_tokens: row.tokens_out,
        },
        attempts: payload.attempts,
        created_at: row.created_at,
    }))
}

/// One stored brief, latest by `created_at` or exactly matching `key`.
pub fn get_brief(
    connection: &Connection,
    source_id: &str,
    key: Option<BriefCacheKey<'_>>,
) -> Result<Option<BriefRecord>, DbError> {
    let Some(row) = get_brief_row(connection, source_id, key)? else {
        return Ok(None);
    };
    record_from_row(connection, row)
}

/// Every stored brief, newest first, optionally scoped to one source.
///
/// `list` does not load anchor rows: only the newest brief of a source owns
/// anchors after a save, so attaching them to older records would be a lie.
pub fn list_briefs(
    connection: &Connection,
    source_id: Option<&str>,
) -> Result<Vec<BriefRecord>, DbError> {
    let mut statement = connection.prepare(&format!(
        "SELECT {BRIEF_COLUMNS} FROM briefs
          WHERE (:source_id IS NULL OR source_id = :source_id) AND status = 'ready'
          ORDER BY created_at DESC, id DESC"
    ))?;
    let rows = statement
        .query_map(
            named_params! { ":source_id": source_id },
            brief_row_from_row,
        )?
        .collect::<Result<Vec<_>, _>>()?;

    let mut records = Vec::new();
    for row in rows {
        if let Some(record) = record_from_row(connection, row)? {
            records.push(BriefRecord {
                anchors: Vec::new(),
                ..record
            });
        }
    }
    Ok(records)
}

/// One transaction: upsert the row, replace only its own anchors, insert the
/// new ones. A failure after the brief write rolls both back.
pub fn save_brief(
    connection: &Connection,
    input: &NewBrief<'_>,
    anchors: &[NewBriefAnchor<'_>],
) -> Result<BriefRecord, DbError> {
    let transaction = connection.unchecked_transaction()?;

    let stored = upsert_brief(&transaction, input)?;

    // The upsert keeps the existing row's id on a cache-key conflict, so this
    // removes exactly the anchors of the brief this save replaces. A different
    // model or content hash is another brief and keeps its anchors.
    anchors::delete_brief_anchors(&transaction, &stored.id)?;

    for anchor in anchors {
        anchors::insert_anchor(
            &transaction,
            &NewAnchor {
                source_id: input.source_id,
                section_id: None,
                owner_kind: "brief_claim",
                owner_id: &anchor_owner_id(&stored.id, anchor.claim_id),
                quote_index: anchor.quote_index,
                quote: anchor.quote,
                prefix: anchor.prefix,
                suffix: anchor.suffix,
                page: anchor.page,
                rects: anchor.rects,
                method: anchor.method,
                confidence: anchor.confidence,
                char_start: anchor.char_start,
                char_end: anchor.char_end,
            },
        )?;
    }

    transaction.commit()?;

    get_brief(
        connection,
        input.source_id,
        Some(BriefCacheKey {
            content_hash: input.content_hash,
            prompt_version: input.prompt_version,
            model: input.model,
        }),
    )?
    .ok_or_else(|| DbError::Config("the saved brief disappeared".to_string()))
}

/// Deletes every brief of one source together with its claim anchors.
pub fn delete_briefs_for_source(
    connection: &Connection,
    source_id: &str,
) -> Result<usize, DbError> {
    let transaction = connection.unchecked_transaction()?;
    anchors::delete_brief_anchors_for_source(&transaction, source_id)?;
    let removed = transaction.execute(
        "DELETE FROM briefs WHERE source_id = :source_id",
        named_params! { ":source_id": source_id },
    )?;
    transaction.commit()?;
    Ok(removed)
}

/// Usage for one `YYYY-MM` UTC month, aggregated from stored brief rows.
///
/// Source: the `briefs.tokens_in` / `briefs.tokens_out` columns that
/// `brief_save` writes (the same values the reader shows as `usage`), grouped by
/// `briefs.provider` and `briefs.model`. The provider is what tells the budget
/// whether a run is billed; rows written before the provider column report
/// `null` and stay grouped under it. The month is read from `briefs.created_at`,
/// stored as ISO-8601 UTC (`YYYY-MM-DDTHH:MM:SS.sssZ`). A row whose two counters
/// are both zero is treated as unrecorded usage and skipped, so a month with no
/// brief and a month with only usage-less rows both return zeros. Rows are
/// ordered by model, then provider, and the totals are the sum of the rows.
pub fn usage_for_month(connection: &Connection, month: &str) -> Result<MonthUsage, DbError> {
    let mut statement = connection.prepare(
        "SELECT provider, model,
                COUNT(*) AS calls,
                COALESCE(SUM(tokens_in), 0) AS input_tokens,
                COALESCE(SUM(tokens_out), 0) AS output_tokens
           FROM briefs
          WHERE strftime('%Y-%m', created_at) = :month
            AND (tokens_in <> 0 OR tokens_out <> 0)
          GROUP BY provider, model
          ORDER BY model, provider",
    )?;
    let models = statement
        .query_map(named_params! { ":month": month }, |row| {
            Ok(ModelMonthUsage {
                provider: row.get(0)?,
                model: row.get(1)?,
                calls: row.get(2)?,
                input_tokens: row.get(3)?,
                output_tokens: row.get(4)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;

    let calls = models.iter().map(|model| model.calls).sum();
    let input_tokens = models.iter().map(|model| model.input_tokens).sum();
    let output_tokens = models.iter().map(|model| model.output_tokens).sum();

    Ok(MonthUsage {
        month: month.to_string(),
        calls,
        input_tokens,
        output_tokens,
        models,
    })
}

/// The current UTC month, as returned by `strftime('%Y-%m', 'now')`.
pub fn current_month_usage(connection: &Connection) -> Result<MonthUsage, DbError> {
    let month: String =
        connection.query_row("SELECT strftime('%Y-%m','now')", [], |row| row.get(0))?;
    usage_for_month(connection, &month)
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
                params![id, r#"{"id":"x"}"#, format!("key-{id}"), "A paper"],
            )?;
            Ok(())
        })
        .expect("the source row should insert");
    }

    fn coverage() -> CoverageStats {
        CoverageStats {
            resolved_claims: 1,
            total_claims: 2,
            coverage: 0.5,
            exact_quotes: 1,
            fuzzy_quotes: 0,
            orphan_quotes: 1,
        }
    }

    const BRIEF_JSON: &str = r#"{
        "tldr": "A short summary of the paper.",
        "sections": [{
            "sectionId": "s1",
            "summary": "The method section.",
            "claims": [
                {"id": "c1", "text": "A claim.", "kind": "method",
                 "quotes": [{"text": "Routing is stable across seeds"}]},
                {"id": "c2", "text": "Another claim.", "kind": "result",
                 "quotes": [{"text": "This quote is not in the paper"}]}
            ]
        }],
        "terms": [],
        "openQuestions": []
    }"#;

    fn new_brief<'a>(content_hash: &'a str, created_at: Option<&'a str>) -> NewBrief<'a> {
        NewBrief {
            source_id: "src-1",
            content_hash,
            prompt_version: "brief@1",
            model: "mock-document",
            provider: Some("mock"),
            brief_json: BRIEF_JSON,
            usage: BriefUsage {
                input_tokens: 100,
                output_tokens: 50,
            },
            attempts: 1,
            coverage: coverage(),
            created_at,
        }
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

    fn brief_anchor<'a>(rects: &'a [AnchorRect]) -> NewBriefAnchor<'a> {
        NewBriefAnchor {
            claim_id: "c1",
            quote_index: 0,
            quote: "Routing is stable across seeds",
            page: Some(2),
            rects,
            prefix: "we show that ",
            suffix: " today",
            char_start: Some(10),
            char_end: Some(39),
            method: "exact",
            confidence: 1.0,
        }
    }

    fn orphan_anchor<'a>() -> NewBriefAnchor<'a> {
        NewBriefAnchor {
            claim_id: "c2",
            quote_index: 0,
            quote: "This quote is not in the paper",
            page: None,
            rects: &[],
            prefix: "",
            suffix: "",
            char_start: None,
            char_end: None,
            method: "orphan",
            confidence: 0.0,
        }
    }

    #[test]
    fn upsert_replaces_on_the_same_key_triple() {
        let (_temp, db) = open("briefs-upsert");
        insert_source(&db, "src-1");

        db.with_connection(|connection| {
            upsert_brief(connection, &new_brief("hash-a", None))?;
            let mut second = new_brief("hash-a", None);
            second.attempts = 2;
            second.usage = BriefUsage {
                input_tokens: 300,
                output_tokens: 90,
            };
            upsert_brief(connection, &second)?;
            let count: i64 =
                connection.query_row("SELECT COUNT(*) FROM briefs", [], |row| row.get(0))?;
            assert_eq!(count, 1, "the same cache key replaces one row");
            Ok(())
        })
        .expect("the upsert should run");

        let stored = db
            .with_connection(|connection| get_brief(connection, "src-1", None))
            .expect("the read should run")
            .expect("the brief should exist");
        assert_eq!(stored.attempts, 2);
        assert_eq!(stored.usage.input_tokens, 300);
    }

    #[test]
    fn get_brief_returns_the_latest_and_matches_an_exact_key() {
        let (_temp, db) = open("briefs-latest");
        insert_source(&db, "src-1");

        db.with_connection(|connection| {
            upsert_brief(
                connection,
                &new_brief("hash-old", Some("2026-11-20T10:00:00.000Z")),
            )?;
            upsert_brief(
                connection,
                &new_brief("hash-new", Some("2026-11-21T10:00:00.000Z")),
            )?;
            Ok(())
        })
        .expect("the upserts should run");

        let latest = db
            .with_connection(|connection| get_brief(connection, "src-1", None))
            .expect("the read should run")
            .expect("a brief should exist");
        assert_eq!(latest.content_hash, "hash-new");

        let exact = db
            .with_connection(|connection| {
                get_brief(
                    connection,
                    "src-1",
                    Some(BriefCacheKey {
                        content_hash: "hash-old",
                        prompt_version: "brief@1",
                        model: "mock-document",
                    }),
                )
            })
            .expect("the read should run")
            .expect("the older cache key should resolve");
        assert_eq!(exact.content_hash, "hash-old");
    }

    #[test]
    fn save_writes_anchors_as_brief_claims_with_their_quote_index() {
        let (_temp, db) = open("briefs-anchors");
        insert_source(&db, "src-1");
        let rects = rects();
        let anchors = [brief_anchor(&rects), orphan_anchor()];

        let saved = db
            .with_connection(|connection| {
                save_brief(connection, &new_brief("hash-a", None), &anchors)
            })
            .expect("the brief should save");

        assert_eq!(saved.anchors.len(), 2);
        let exact = saved
            .anchors
            .iter()
            .find(|anchor| anchor.claim_id == "c1")
            .expect("the exact anchor should exist");
        assert_eq!(exact.section_id, "s1");
        assert_eq!(exact.quote_index, 0);
        assert_eq!(exact.method, "exact");
        let orphan = saved
            .anchors
            .iter()
            .find(|anchor| anchor.claim_id == "c2")
            .expect("the orphan anchor should exist");
        assert_eq!(orphan.page, None);
        assert_eq!(orphan.method, "orphan");

        let owners = db
            .with_connection(|connection| {
                let mut statement = connection
                    .prepare("SELECT owner_kind, owner_id FROM anchors ORDER BY owner_id")?;
                let rows = statement
                    .query_map([], |row| {
                        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            })
            .expect("the anchors should be readable");
        let expected: Vec<(String, String)> = ["c1", "c2"]
            .iter()
            .map(|claim| ("brief_claim".to_string(), anchor_owner_id(&saved.id, claim)))
            .collect();
        assert_eq!(owners, expected);
        assert_eq!(
            owners
                .iter()
                .map(|(_, owner_id)| claim_id_from_owner(owner_id, &saved.id).unwrap())
                .collect::<Vec<_>>(),
            vec!["c1", "c2"]
        );
    }

    #[test]
    fn a_resave_replaces_its_own_brief_anchors_but_keeps_annotation_anchors() {
        let (_temp, db) = open("briefs-stale");
        insert_source(&db, "src-1");
        let rects = rects();

        let annotation = db
            .with_connection(|connection| {
                anchors::insert_anchor(
                    connection,
                    &NewAnchor {
                        source_id: "src-1",
                        section_id: None,
                        owner_kind: "annotation",
                        owner_id: "ann-1",
                        quote_index: 0,
                        quote: "Routing is stable.",
                        prefix: "",
                        suffix: "",
                        page: Some(1),
                        rects: &rects,
                        method: "exact",
                        confidence: 1.0,
                        char_start: Some(0),
                        char_end: Some(17),
                    },
                )
            })
            .expect("the annotation anchor should insert");

        let anchors = [brief_anchor(&rects)];
        db.with_connection(|connection| {
            save_brief(connection, &new_brief("hash-a", None), &anchors)?;
            // The same cache key replaces the same brief row and its anchors.
            save_brief(connection, &new_brief("hash-a", None), &anchors)?;

            let brief_owned: i64 = connection.query_row(
                "SELECT COUNT(*) FROM anchors WHERE owner_kind = 'brief_claim'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(brief_owned, 1, "the old brief anchors are replaced");

            let kept = anchors::get_anchor(connection, &annotation.id)?;
            assert!(kept.is_some(), "an annotation anchor is never touched");
            Ok(())
        })
        .expect("the saves should run");
    }

    #[test]
    fn saving_a_second_brief_keeps_the_first_briefs_anchors() {
        let (_temp, db) = open("briefs-second-model");
        insert_source(&db, "src-1");
        let rects = rects();
        let anchors = [brief_anchor(&rects)];

        let (first, second) = db
            .with_connection(|connection| {
                let first = save_brief(connection, &new_brief("hash-a", None), &anchors)?;
                let mut other_model = new_brief("hash-a", None);
                other_model.model = "other-model";
                let second = save_brief(connection, &other_model, &anchors)?;
                Ok((first, second))
            })
            .expect("both briefs should save");

        assert_ne!(first.id, second.id, "a different model is another brief");

        let (first_anchors, second_anchors) = db
            .with_connection(|connection| {
                let first = get_brief(
                    connection,
                    "src-1",
                    Some(BriefCacheKey {
                        content_hash: "hash-a",
                        prompt_version: "brief@1",
                        model: "mock-document",
                    }),
                )?
                .expect("the first brief should still exist");
                let second = get_brief(
                    connection,
                    "src-1",
                    Some(BriefCacheKey {
                        content_hash: "hash-a",
                        prompt_version: "brief@1",
                        model: "other-model",
                    }),
                )?
                .expect("the second brief should exist");
                Ok((first.anchors.len(), second.anchors.len()))
            })
            .expect("the briefs should be readable");

        assert_eq!(first_anchors, 1, "the first brief keeps its anchor");
        assert_eq!(second_anchors, 1, "the second brief has its own anchor");
    }

    #[test]
    fn a_failed_anchor_rolls_the_brief_row_back_too() {
        let (_temp, db) = open("briefs-rollback");
        insert_source(&db, "src-1");
        let rects = rects();
        let too_long = "x".repeat(501);
        let anchors = [NewBriefAnchor {
            claim_id: "c1",
            quote_index: 0,
            quote: &too_long,
            page: Some(2),
            rects: &rects,
            prefix: "",
            suffix: "",
            char_start: Some(0),
            char_end: Some(10),
            method: "exact",
            confidence: 1.0,
        }];

        let outcome = db.with_connection(|connection| {
            save_brief(connection, &new_brief("hash-a", None), &anchors)
        });
        assert!(outcome.is_err(), "the quote CHECK should reject the anchor");

        db.with_connection(|connection| {
            let briefs: i64 =
                connection.query_row("SELECT COUNT(*) FROM briefs", [], |row| row.get(0))?;
            let anchors: i64 =
                connection.query_row("SELECT COUNT(*) FROM anchors", [], |row| row.get(0))?;
            assert_eq!(briefs, 0, "the brief write rolled back with the anchor");
            assert_eq!(anchors, 0);
            Ok(())
        })
        .expect("the counts should be readable");
    }

    #[test]
    fn delete_briefs_for_source_removes_rows_and_anchors_only_for_that_source() {
        let (_temp, db) = open("briefs-delete");
        insert_source(&db, "src-1");
        insert_source(&db, "src-2");
        let rects = rects();
        let anchors = [brief_anchor(&rects)];

        db.with_connection(|connection| {
            save_brief(connection, &new_brief("hash-a", None), &anchors)?;
            let mut other = new_brief("hash-a", None);
            other.source_id = "src-2";
            save_brief(connection, &other, &anchors)?;
            let removed = delete_briefs_for_source(connection, "src-1")?;
            assert_eq!(removed, 1);
            Ok(())
        })
        .expect("the delete should run");

        db.with_connection(|connection| {
            let remaining: i64 =
                connection.query_row("SELECT COUNT(*) FROM briefs", [], |row| row.get(0))?;
            assert_eq!(remaining, 1, "the other source's brief stays");
            let kept = get_brief(connection, "src-2", None)?;
            assert!(kept.is_some());
            Ok(())
        })
        .expect("the surviving brief should be readable");
    }

    fn current_month(db: &Db) -> String {
        db.with_connection(|connection| {
            Ok(connection.query_row("SELECT strftime('%Y-%m','now')", [], |row| row.get(0))?)
        })
        .expect("the current month should be readable")
    }

    fn usage_now(db: &Db) -> MonthUsage {
        db.with_connection(current_month_usage)
            .expect("the usage query should run")
    }

    fn insert_usage_brief(
        db: &Db,
        id: &str,
        provider: Option<&str>,
        model: &str,
        tokens_in: i64,
        tokens_out: i64,
        created_at: &str,
    ) {
        db.with_connection(|connection| {
            connection.execute(
                "INSERT INTO briefs (
                     id, source_id, content_hash, prompt_version, model, provider, status,
                     file_path, tokens_in, tokens_out, created_at)
                 VALUES (?1, 'src-1', ?2, 'brief@1', ?3, ?4, 'ready',
                         'sources/src-1/brief.json', ?5, ?6, ?7)",
                params![
                    id,
                    format!("hash-{id}"),
                    model,
                    provider,
                    tokens_in,
                    tokens_out,
                    created_at
                ],
            )?;
            Ok(())
        })
        .expect("the usage brief should insert");
    }

    #[test]
    fn a_month_without_briefs_reports_zeros() {
        let (_temp, db) = open("briefs-usage-empty");

        let usage = usage_now(&db);

        assert_eq!(usage.month, current_month(&db));
        assert_eq!(usage.calls, 0);
        assert_eq!(usage.input_tokens, 0);
        assert_eq!(usage.output_tokens, 0);
        assert!(usage.models.is_empty());
    }

    #[test]
    fn aggregates_the_current_month_by_model() {
        let (_temp, db) = open("briefs-usage-models");
        insert_source(&db, "src-1");
        let in_month = format!("{}-15T10:00:00.000Z", current_month(&db));
        insert_usage_brief(
            &db,
            "brief-a1",
            Some("anthropic"),
            "model-a",
            100,
            50,
            &in_month,
        );
        insert_usage_brief(
            &db,
            "brief-a2",
            Some("anthropic"),
            "model-a",
            20,
            10,
            &in_month,
        );
        insert_usage_brief(
            &db,
            "brief-b1",
            Some("anthropic"),
            "model-b",
            7,
            3,
            &in_month,
        );

        let usage = usage_now(&db);

        assert_eq!(usage.calls, 3);
        assert_eq!(usage.input_tokens, 127);
        assert_eq!(usage.output_tokens, 63);
        assert_eq!(
            usage.models,
            vec![
                ModelMonthUsage {
                    provider: Some("anthropic".to_string()),
                    model: "model-a".to_string(),
                    calls: 2,
                    input_tokens: 120,
                    output_tokens: 60,
                },
                ModelMonthUsage {
                    provider: Some("anthropic".to_string()),
                    model: "model-b".to_string(),
                    calls: 1,
                    input_tokens: 7,
                    output_tokens: 3,
                },
            ]
        );
    }

    #[test]
    fn groups_the_same_model_by_provider_and_keeps_legacy_rows_null() {
        let (_temp, db) = open("briefs-usage-providers");
        insert_source(&db, "src-1");
        let in_month = format!("{}-12T10:00:00.000Z", current_month(&db));
        insert_usage_brief(
            &db,
            "brief-hosted",
            Some("anthropic"),
            "claude-sonnet-4-6",
            100,
            10,
            &in_month,
        );
        insert_usage_brief(
            &db,
            "brief-sub",
            Some("opencode"),
            "claude-sonnet-4-6",
            70,
            7,
            &in_month,
        );
        insert_usage_brief(
            &db,
            "brief-legacy",
            None,
            "claude-sonnet-4-6",
            5,
            5,
            &in_month,
        );

        let usage = usage_now(&db);

        assert_eq!(
            usage.models,
            vec![
                ModelMonthUsage {
                    provider: None,
                    model: "claude-sonnet-4-6".to_string(),
                    calls: 1,
                    input_tokens: 5,
                    output_tokens: 5,
                },
                ModelMonthUsage {
                    provider: Some("anthropic".to_string()),
                    model: "claude-sonnet-4-6".to_string(),
                    calls: 1,
                    input_tokens: 100,
                    output_tokens: 10,
                },
                ModelMonthUsage {
                    provider: Some("opencode".to_string()),
                    model: "claude-sonnet-4-6".to_string(),
                    calls: 1,
                    input_tokens: 70,
                    output_tokens: 7,
                },
            ]
        );
        assert_eq!(usage.calls, 3);
        assert_eq!(usage.input_tokens, 175);
        assert_eq!(usage.output_tokens, 22);
    }

    #[test]
    fn a_regeneration_records_the_latest_provider_for_the_whole_row() {
        let (_temp, db) = open("briefs-provider-latest");
        insert_source(&db, "src-1");

        db.with_connection(|connection| {
            let mut first = new_brief("hash-a", None);
            first.provider = Some("opencode");
            upsert_brief(connection, &first)?;

            // Usage is accumulated per brief row; a section regenerated with
            // another provider overwrites the attribution of the whole row.
            let mut second = new_brief("hash-a", None);
            second.provider = Some("anthropic");
            second.usage = BriefUsage {
                input_tokens: 300,
                output_tokens: 90,
            };
            upsert_brief(connection, &second)?;

            let provider: Option<String> = connection.query_row(
                "SELECT provider FROM briefs WHERE source_id = 'src-1'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(provider.as_deref(), Some("anthropic"));
            Ok(())
        })
        .expect("the upserts should run");
    }

    #[test]
    fn excludes_a_brief_from_the_previous_month() {
        let (_temp, db) = open("briefs-usage-previous-month");
        insert_source(&db, "src-1");
        let previous: String = db
            .with_connection(|connection| {
                Ok(connection.query_row(
                    "SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now','-31 days')",
                    [],
                    |row| row.get(0),
                )?)
            })
            .expect("the previous month timestamp should be readable");
        insert_usage_brief(
            &db,
            "brief-old",
            Some("anthropic"),
            "model-a",
            999,
            999,
            &previous,
        );

        let usage = usage_now(&db);

        assert_eq!(usage.calls, 0);
        assert_eq!(usage.input_tokens, 0);
        assert_eq!(usage.output_tokens, 0);
        assert!(usage.models.is_empty());
    }

    #[test]
    fn a_row_without_usage_is_skipped_without_failing() {
        let (_temp, db) = open("briefs-usage-missing");
        insert_source(&db, "src-1");
        let in_month = format!("{}-02T10:00:00.000Z", current_month(&db));
        insert_usage_brief(
            &db,
            "brief-no-usage",
            Some("anthropic"),
            "model-a",
            0,
            0,
            &in_month,
        );

        let usage = usage_now(&db);

        assert_eq!(usage.calls, 0);
        assert!(usage.models.is_empty());
    }
}
