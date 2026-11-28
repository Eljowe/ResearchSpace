//! Tag commands.
//!
//! Tags live in `sources.tags_json`, so one command both writes the list and
//! returns the updated row: the renderer never needs a second read. The payload
//! and result schemas live in `src/services/contracts.ts`; the typed client is
//! `src/services/tags.ts`.

use serde::Serialize;
use serde_json::json;
use tauri::State;

use crate::db::tags::{self, SourceTagsRow, TagError};
use crate::db::Db;
use crate::error::CommandError;

/// `source_tags_set` result: the updated row wrapped in `{ source }`, matching
/// `update_source_metadata`'s shape.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SourceTagsResult {
    pub source: SourceTagsRow,
}

/// Replaces the tags of one source and returns the stored row.
#[tauri::command]
pub fn source_tags_set(
    db: State<'_, Db>,
    source_id: String,
    tags: Vec<String>,
) -> Result<SourceTagsResult, CommandError> {
    if source_id.trim().is_empty() {
        return Err(CommandError::validation("A source id is required.")
            .with_details(json!({ "field": "sourceId" })));
    }

    let outcome = db
        .with_connection(|connection| Ok(tags::set_source_tags(connection, &source_id, &tags)))
        .map_err(|error| {
            CommandError::internal("The library database could not save the tags.")
                .with_details(json!({ "reason": error.to_string() }))
        })?;
    let source = outcome.map_err(CommandError::from)?;

    Ok(SourceTagsResult { source })
}

/// Reads the tags of one source without changing them.
#[tauri::command]
pub fn source_tags_get(
    db: State<'_, Db>,
    source_id: String,
) -> Result<SourceTagsResult, CommandError> {
    if source_id.trim().is_empty() {
        return Err(CommandError::validation("A source id is required.")
            .with_details(json!({ "field": "sourceId" })));
    }

    let outcome = db
        .with_connection(|connection| Ok(tags::get_source_tags(connection, &source_id)))
        .map_err(|error| {
            CommandError::internal("The library database could not read the tags.")
                .with_details(json!({ "reason": error.to_string() }))
        })?;
    let source = outcome.map_err(|error| match error {
        TagError::Db(source) => {
            CommandError::internal("The library database could not read the tags.")
                .with_details(json!({ "reason": source.to_string() }))
        }
        other => CommandError::from(other),
    })?;

    Ok(SourceTagsResult { source })
}

impl From<TagError> for CommandError {
    fn from(error: TagError) -> Self {
        match error {
            TagError::TooMany { max } => {
                CommandError::validation(format!("A paper can carry at most {max} tags."))
                    .with_details(json!({ "field": "tags", "max": max }))
            }
            TagError::TooLong { max } => {
                CommandError::validation(format!("A tag can be at most {max} characters."))
                    .with_details(json!({ "field": "tags", "maxChars": max }))
            }
            TagError::NotFound(id) => CommandError::not_found(format!("No source with id {id}.")),
            TagError::Db(source) => {
                CommandError::internal("The library database could not save the tags.")
                    .with_details(json!({ "reason": source.to_string() }))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::DbError;
    use crate::error::ErrorCode;

    #[test]
    fn maps_the_limit_to_validation_with_the_maximum() {
        let error = CommandError::from(TagError::TooMany {
            max: tags::TAG_LIMIT,
        });

        assert_eq!(error.code, ErrorCode::Validation);
        assert_eq!(
            error.details,
            Some(json!({ "field": "tags", "max": tags::TAG_LIMIT }))
        );
        assert!(error.message.contains("50"));
    }

    #[test]
    fn maps_a_too_long_tag_to_validation_with_the_character_cap() {
        let error = CommandError::from(TagError::TooLong {
            max: tags::TAG_MAX_CHARS,
        });

        assert_eq!(error.code, ErrorCode::Validation);
        assert_eq!(
            error.details,
            Some(json!({ "field": "tags", "maxChars": tags::TAG_MAX_CHARS }))
        );
        assert!(error.message.contains("64"));
    }

    #[test]
    fn maps_a_missing_source_to_not_found() {
        let error = CommandError::from(TagError::NotFound("src-1".to_string()));

        assert_eq!(error.code, ErrorCode::NotFound);
        assert_eq!(error.message, "No source with id src-1.");
    }

    #[test]
    fn maps_a_database_failure_to_internal() {
        let error = CommandError::from(TagError::Db(DbError::Config("disk is full".to_string())));

        assert_eq!(error.code, ErrorCode::Internal);
        assert_eq!(error.details, Some(json!({ "reason": "disk is full" })));
    }
}
