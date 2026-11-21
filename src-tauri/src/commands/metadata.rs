//! DOI and arXiv metadata lookup.
//!
//! The command is a thin adapter: it validates the identifier pair, moves the
//! blocking HTTP work onto Tauri's blocking pool, and maps the module error to
//! the command contract. The renderer receives
//! `{ csl: <CSL-JSON>, source: "crossref" | "arxiv" }`.

use crate::error::CommandError;
use crate::metadata::{
    self, MetadataError, MetadataLookup, MetadataRequest, ReqwestFetcher, RetryPolicy,
};

/// Looks up one DOI or one arXiv id.
///
/// Exactly one argument must be present; anything else is `E_VALIDATION`.
#[tauri::command]
pub async fn lookup_metadata(
    doi: Option<String>,
    arxiv_id: Option<String>,
) -> Result<MetadataLookup, CommandError> {
    let request = MetadataRequest::from_args(doi, arxiv_id).map_err(CommandError::from)?;

    tauri::async_runtime::spawn_blocking(move || {
        let fetcher = ReqwestFetcher::new().map_err(CommandError::from)?;
        metadata::lookup(&request, &fetcher, RetryPolicy::default()).map_err(CommandError::from)
    })
    .await
    .map_err(|error| CommandError::internal(format!("The metadata lookup task failed: {error}")))?
}

impl From<MetadataError> for CommandError {
    fn from(error: MetadataError) -> Self {
        match error {
            MetadataError::Validation(message) => CommandError::validation(message),
            MetadataError::Upstream(message) => CommandError::metadata_upstream(message),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::ErrorCode;

    #[test]
    fn maps_validation_errors_to_the_validation_code() {
        let error = CommandError::from(MetadataError::Validation("bad id".into()));
        assert_eq!(error.code, ErrorCode::Validation);
    }

    #[test]
    fn maps_provider_failures_to_the_metadata_upstream_code() {
        let error = CommandError::from(MetadataError::Upstream("HTTP 429".into()));
        assert_eq!(error.code, ErrorCode::MetadataUpstream);
        assert_eq!(error.code.as_str(), "E_METADATA_UPSTREAM");
        assert_eq!(error.message, "HTTP 429");
    }
}
