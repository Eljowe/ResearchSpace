//! Search command.
//!
//! `search_all` is a thin adapter over `db::search`: it caps the limit and maps
//! database failures to `CommandError`. The payload and result are mirrored by
//! `searchPayloadSchema` and `searchResultSchema` in
//! `src/services/contracts.ts`; the typed client is `src/services/search.ts`.

use serde::Serialize;
use serde_json::json;
use tauri::State;

use crate::db::search::{self, SearchHit, MAX_SEARCH_LIMIT};
use crate::db::Db;
use crate::error::CommandError;

/// `search_all` result; mirrors `searchResultSchema`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SearchResult {
    pub results: Vec<SearchHit>,
}

/// Searches papers and notes. An empty query returns an empty list; an exotic
/// query is sanitised before it reaches FTS5.
#[tauri::command]
pub fn search_all(
    db: State<'_, Db>,
    query: String,
    limit: Option<u32>,
) -> Result<SearchResult, CommandError> {
    let limit = limit.unwrap_or(MAX_SEARCH_LIMIT).clamp(1, MAX_SEARCH_LIMIT);

    let results = db
        .with_connection(|connection| search::search_all(connection, &query, limit))
        .map_err(|error| {
            CommandError::internal("The search index could not be queried.")
                .with_details(json!({ "reason": error.to_string() }))
        })?;

    Ok(SearchResult { results })
}
