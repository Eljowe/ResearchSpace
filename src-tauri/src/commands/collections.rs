//! Collection and collection-membership commands.
//!
//! Each handler validates its ids, delegates to `db::collections`, and maps
//! failures to `CommandError`. The tree rules (unique sibling names, no cycles)
//! are enforced below the command layer; the command only adds the user-facing
//! message and the failing field. Payload and result schemas live in
//! `src/services/contracts.ts`; the typed client is
//! `src/services/collections.ts`.

use serde::Serialize;
use serde_json::json;
use tauri::State;

use crate::db::collections::{
    self, CollectionDelete, CollectionError, CollectionMembership, CollectionRow,
};
use crate::db::{Db, DbError};
use crate::error::CommandError;

/// `collections_list` result.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CollectionsListResult {
    pub collections: Vec<CollectionRow>,
}

/// `collections_create` / `collections_rename` / `collections_move` result.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CollectionResult {
    pub collection: CollectionRow,
}

/// `collection_items_list` result.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionMembersResult {
    pub collection_id: String,
    pub source_ids: Vec<String>,
}

fn validate_id(value: &str, field: &str) -> Result<(), CommandError> {
    if value.trim().is_empty() {
        return Err(
            CommandError::validation("An id is required.").with_details(json!({ "field": field }))
        );
    }
    Ok(())
}

fn database_error(error: DbError) -> CommandError {
    CommandError::internal("The collections database could not complete the request.")
        .with_details(json!({ "reason": error.to_string() }))
}

/// Lists every collection with its membership count. A `project_id` scopes the
/// tree: unfiled collections appear under every project, a set project adds
/// only its own.
#[tauri::command]
pub fn collections_list(
    db: State<'_, Db>,
    project_id: Option<String>,
) -> Result<CollectionsListResult, CommandError> {
    let project_id = project_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());

    let collections = db
        .with_connection(|connection| collections::list_collections(connection, project_id))
        .map_err(database_error)?;
    Ok(CollectionsListResult { collections })
}

/// Creates a collection under `parent_id`, or at the root when it is null. A
/// `project_id` files it under that project; omitted leaves it unfiled.
#[tauri::command]
pub fn collections_create(
    db: State<'_, Db>,
    name: String,
    parent_id: Option<String>,
    project_id: Option<String>,
) -> Result<CollectionResult, CommandError> {
    if let Some(parent) = parent_id.as_deref() {
        validate_id(parent, "parentId")?;
    }
    let project_id = project_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());

    let outcome = db
        .with_connection(|connection| {
            Ok(collections::create_collection(
                connection,
                parent_id.as_deref(),
                &name,
                project_id,
            ))
        })
        .map_err(database_error)?;
    let collection = outcome.map_err(CommandError::from)?;

    Ok(CollectionResult { collection })
}

/// Renames one collection, keeping its parent.
#[tauri::command]
pub fn collections_rename(
    db: State<'_, Db>,
    id: String,
    name: String,
) -> Result<CollectionResult, CommandError> {
    validate_id(&id, "id")?;

    let outcome = db
        .with_connection(|connection| Ok(collections::rename_collection(connection, &id, &name)))
        .map_err(database_error)?;
    let collection = outcome.map_err(CommandError::from)?;

    Ok(CollectionResult { collection })
}

/// Moves one collection under `parent_id`, or to the root when it is null.
#[tauri::command]
pub fn collections_move(
    db: State<'_, Db>,
    id: String,
    parent_id: Option<String>,
) -> Result<CollectionResult, CommandError> {
    validate_id(&id, "id")?;
    if let Some(parent) = parent_id.as_deref() {
        validate_id(parent, "parentId")?;
    }

    let outcome = db
        .with_connection(|connection| {
            Ok(collections::move_collection(
                connection,
                &id,
                parent_id.as_deref(),
            ))
        })
        .map_err(database_error)?;
    let collection = outcome.map_err(CommandError::from)?;

    Ok(CollectionResult { collection })
}

/// Deletes a collection; its papers are kept, only memberships go.
#[tauri::command]
pub fn collections_delete(db: State<'_, Db>, id: String) -> Result<CollectionDelete, CommandError> {
    validate_id(&id, "id")?;

    let outcome = db
        .with_connection(|connection| Ok(collections::delete_collection(connection, &id)))
        .map_err(database_error)?;
    outcome.map_err(CommandError::from)
}

/// Adds one paper to a collection; adding twice is a no-op.
#[tauri::command]
pub fn collection_items_add(
    db: State<'_, Db>,
    collection_id: String,
    source_id: String,
) -> Result<CollectionMembership, CommandError> {
    validate_id(&collection_id, "collectionId")?;
    validate_id(&source_id, "sourceId")?;

    let outcome = db
        .with_connection(|connection| {
            Ok(collections::add_collection_item(
                connection,
                &collection_id,
                &source_id,
            ))
        })
        .map_err(database_error)?;
    outcome.map_err(CommandError::from)
}

/// Removes one paper from a collection; an absent membership is a no-op.
#[tauri::command]
pub fn collection_items_remove(
    db: State<'_, Db>,
    collection_id: String,
    source_id: String,
) -> Result<CollectionMembership, CommandError> {
    validate_id(&collection_id, "collectionId")?;
    validate_id(&source_id, "sourceId")?;

    let outcome = db
        .with_connection(|connection| {
            Ok(collections::remove_collection_item(
                connection,
                &collection_id,
                &source_id,
            ))
        })
        .map_err(database_error)?;
    outcome.map_err(CommandError::from)
}

/// Lists the live source ids in one collection, in stored order.
#[tauri::command]
pub fn collection_items_list(
    db: State<'_, Db>,
    collection_id: String,
) -> Result<CollectionMembersResult, CommandError> {
    validate_id(&collection_id, "collectionId")?;

    let outcome = db
        .with_connection(|connection| {
            Ok(collections::list_collection_members(
                connection,
                &collection_id,
            ))
        })
        .map_err(database_error)?;
    let source_ids = outcome.map_err(CommandError::from)?;

    Ok(CollectionMembersResult {
        collection_id,
        source_ids,
    })
}

impl From<CollectionError> for CommandError {
    fn from(error: CollectionError) -> Self {
        match error {
            CollectionError::Validation { field, message } => {
                CommandError::validation(message).with_details(json!({ "field": field }))
            }
            CollectionError::NotFound(id) => {
                CommandError::not_found(format!("No collection with id {id}."))
            }
            CollectionError::DuplicateName { name } => CommandError::validation(format!(
                "A collection named \"{name}\" already exists here."
            ))
            .with_details(json!({ "field": "name" })),
            CollectionError::Cycle => CommandError::validation(
                "A collection cannot be moved inside itself or one of its sub-collections.",
            )
            .with_details(json!({ "field": "parentId" })),
            CollectionError::Db(source) => {
                CommandError::internal("The collections database could not complete the request.")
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
    fn maps_a_duplicate_name_to_validation_with_the_name_field() {
        let error = CommandError::from(CollectionError::DuplicateName {
            name: "Reading".to_string(),
        });

        assert_eq!(error.code, ErrorCode::Validation);
        assert_eq!(error.details, Some(json!({ "field": "name" })));
        assert_eq!(
            error.message,
            "A collection named \"Reading\" already exists here."
        );
    }

    #[test]
    fn maps_a_cycle_to_validation_with_the_parent_field() {
        let error = CommandError::from(CollectionError::Cycle);

        assert_eq!(error.code, ErrorCode::Validation);
        assert_eq!(error.details, Some(json!({ "field": "parentId" })));
        assert!(error.message.contains("itself"));
    }

    #[test]
    fn maps_a_missing_collection_to_not_found() {
        let error = CommandError::from(CollectionError::NotFound("col-1".to_string()));

        assert_eq!(error.code, ErrorCode::NotFound);
        assert_eq!(error.message, "No collection with id col-1.");
    }

    #[test]
    fn maps_a_name_validation_error_with_its_field() {
        let error = CommandError::from(CollectionError::Validation {
            field: "name".to_string(),
            message: "A collection name is required.".to_string(),
        });

        assert_eq!(error.code, ErrorCode::Validation);
        assert_eq!(error.details, Some(json!({ "field": "name" })));
    }

    #[test]
    fn maps_a_database_failure_to_internal() {
        let error = CommandError::from(CollectionError::Db(DbError::Config(
            "disk is full".to_string(),
        )));

        assert_eq!(error.code, ErrorCode::Internal);
        assert_eq!(error.details, Some(json!({ "reason": "disk is full" })));
    }

    #[test]
    fn rejects_a_blank_id_with_the_field() {
        let error = validate_id("   ", "collectionId").expect_err("a blank id must be rejected");

        assert_eq!(error.code, ErrorCode::Validation);
        assert_eq!(error.details, Some(json!({ "field": "collectionId" })));
        assert!(validate_id("col-1", "id").is_ok());
    }
}
