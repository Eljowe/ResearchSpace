//! Metadata write commands.
//!
//! `update_source_metadata` validates the CSL record and updates the row in one
//! transaction below the command layer. The payload and result are mirrored by
//! `updateSourceMetadataPayloadSchema` and `sourceMetadataSchema` in
//! `src/services/contracts.ts`.

use serde::Serialize;
use serde_json::Value;
use tauri::State;

use crate::db::sources::{self, SourceMetadataError, SourceMetadataRow};
use crate::db::Db;
use crate::error::CommandError;

/// `update_source_metadata` result: the updated row wrapped in `{ source }`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct UpdateSourceMetadataResult {
    pub source: SourceMetadataRow,
}

#[tauri::command]
pub fn update_source_metadata(
    db: State<'_, Db>,
    source_id: String,
    csl: Value,
) -> Result<UpdateSourceMetadataResult, CommandError> {
    if source_id.trim().is_empty() {
        return Err(CommandError::validation("A source id is required.")
            .with_details(serde_json::json!({ "field": "sourceId" })));
    }

    let outcome = db
        .with_connection(|connection| {
            Ok(sources::update_source_metadata(
                connection, &source_id, &csl,
            ))
        })
        .map_err(|error| {
            CommandError::internal("The library database could not update the metadata.")
                .with_details(serde_json::json!({ "reason": error.to_string() }))
        })?;
    let source = outcome.map_err(CommandError::from)?;

    Ok(UpdateSourceMetadataResult { source })
}

impl From<SourceMetadataError> for CommandError {
    fn from(error: SourceMetadataError) -> Self {
        match error {
            SourceMetadataError::Validation { field, message } => CommandError::validation(message)
                .with_details(serde_json::json!({ "field": field })),
            SourceMetadataError::NotFound(id) => {
                CommandError::not_found(format!("No source with id {id}."))
            }
            SourceMetadataError::Db(source) => {
                CommandError::internal("The library database could not update the metadata.")
                    .with_details(serde_json::json!({ "reason": source.to_string() }))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::ErrorCode;

    #[test]
    fn maps_validation_errors_to_the_validation_code_with_the_field() {
        let error = CommandError::from(SourceMetadataError::Validation {
            field: "issued.date-parts".to_string(),
            message: "The month must be between 1 and 12.".to_string(),
        });

        assert_eq!(error.code, ErrorCode::Validation);
        assert_eq!(
            error.details,
            Some(serde_json::json!({ "field": "issued.date-parts" }))
        );
    }

    #[test]
    fn maps_a_missing_source_to_not_found() {
        let error = CommandError::from(SourceMetadataError::NotFound("src-1".to_string()));

        assert_eq!(error.code, ErrorCode::NotFound);
        assert_eq!(error.message, "No source with id src-1.");
    }
}
