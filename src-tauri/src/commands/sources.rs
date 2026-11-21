//! Metadata write commands.
//!
//! `update_source_metadata` validates the CSL record and updates the row in one
//! transaction below the command layer. The payload and result are mirrored by
//! `updateSourceMetadataPayloadSchema` and `sourceMetadataSchema` in
//! `src/services/contracts.ts`.

use serde::Serialize;
use serde_json::{json, Value};
use tauri::State;

use crate::db::sources::{self, SourceMetadataError, SourceMetadataRow};
use crate::db::sources_list::{
    self, ReadingStatus, SortOrder, SourceListRow, SourceReadingStatusRow, SourceSort,
    SourceStatusError,
};
use crate::db::{Db, DbError};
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

/// `sources_list` result; mirrors `sourceListResultSchema` in
/// `src/services/contracts.ts`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SourcesListResult {
    pub rows: Vec<SourceListRow>,
}

/// `source_reading_status_set` result: the stored row wrapped in `{ source }`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SourceReadingStatusResult {
    pub source: SourceReadingStatusRow,
}

fn database_error(error: DbError) -> CommandError {
    CommandError::internal("The library database could not complete the request.")
        .with_details(json!({ "reason": error.to_string() }))
}

fn invalid_field(field: &str, message: &str) -> CommandError {
    CommandError::validation(message).with_details(json!({ "field": field }))
}

/// Lists live sources for the library table with optional status, collection,
/// tag, and project filters. Sorting and filtering happen in SQLite; the derived
/// columns are read without loading `csl_json` for every row. An unknown
/// `project_id` yields an empty list, not an error.
#[tauri::command]
pub fn sources_list(
    db: State<'_, Db>,
    sort: Option<String>,
    order: Option<String>,
    reading_status: Option<String>,
    collection_id: Option<String>,
    tag: Option<String>,
    project_id: Option<String>,
) -> Result<SourcesListResult, CommandError> {
    let sort = match sort.as_deref() {
        None => SourceSort::Added,
        Some(value) => SourceSort::parse(value)
            .ok_or_else(|| invalid_field("sort", "The sort must be added, year, or title."))?,
    };

    let order = match order.as_deref() {
        None => sort.default_order(),
        Some(value) => SortOrder::parse(value)
            .ok_or_else(|| invalid_field("order", "The order must be asc or desc."))?,
    };

    let status = match reading_status.as_deref() {
        None => None,
        Some(value) => Some(ReadingStatus::parse(value).ok_or_else(|| {
            invalid_field(
                "readingStatus",
                "The reading status must be unread, skimming, or read.",
            )
        })?),
    };

    let collection_id = collection_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let tag = tag
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let project_id = project_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());

    let rows = db
        .with_connection(|connection| {
            sources_list::list_sources(
                connection,
                sort,
                order,
                status,
                collection_id,
                tag,
                project_id,
            )
        })
        .map_err(database_error)?;

    Ok(SourcesListResult { rows })
}

/// Sets one source's reading status. The database layer never downgrades:
/// a lower request returns the stored status unchanged.
#[tauri::command]
pub fn source_reading_status_set(
    db: State<'_, Db>,
    source_id: String,
    status: String,
) -> Result<SourceReadingStatusResult, CommandError> {
    if source_id.trim().is_empty() {
        return Err(invalid_field("sourceId", "A source id is required."));
    }

    let status = ReadingStatus::parse(status.trim()).ok_or_else(|| {
        invalid_field(
            "status",
            "The reading status must be unread, skimming, or read.",
        )
    })?;

    let source = db
        .with_connection(|connection| {
            Ok(sources_list::set_reading_status(
                connection, &source_id, status,
            ))
        })
        .map_err(database_error)?
        .map_err(CommandError::from)?;

    Ok(SourceReadingStatusResult { source })
}

impl From<SourceStatusError> for CommandError {
    fn from(error: SourceStatusError) -> Self {
        match error {
            SourceStatusError::NotFound(id) => {
                CommandError::not_found(format!("No source with id {id}."))
            }
            SourceStatusError::Db(source) => {
                CommandError::internal("The library database could not set the reading status.")
                    .with_details(json!({ "reason": source.to_string() }))
            }
        }
    }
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
