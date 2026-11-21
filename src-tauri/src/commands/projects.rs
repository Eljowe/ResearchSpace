//! Project and project-membership commands (TASKS M7-01).
//!
//! Each handler validates its arguments, delegates to `db::projects`, and maps
//! failures to `CommandError`: a bad or duplicate name is `E_VALIDATION` with
//! the failing field, a missing project is `E_NOT_FOUND`, and a database failure
//! is `E_INTERNAL`. Deleting a project is not offered in v1; archiving is the
//! off-switch and keeps every row. Payload and result schemas live in
//! `src/services/contracts.ts`.

use serde::Serialize;
use serde_json::json;
use tauri::State;

use crate::db::projects::{
    self, ProjectError, ProjectMembership, ProjectRow, ProjectSourceRemoval,
};
use crate::db::{Db, DbError};
use crate::error::CommandError;

/// `projects_list` result; mirrors `projectsListResultSchema`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ProjectsListResult {
    pub projects: Vec<ProjectRow>,
}

/// `projects_create` / `projects_rename` / `projects_archive` /
/// `projects_unarchive` result; mirrors `projectResultSchema`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ProjectResult {
    pub project: ProjectRow,
}

/// `project_sources_list` result; mirrors `projectSourcesResultSchema`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSourcesResult {
    pub project_id: String,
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
    CommandError::internal("The projects database could not complete the request.")
        .with_details(json!({ "reason": error.to_string() }))
}

/// Lists projects in name order with live source counts. Archived projects are
/// hidden unless `include_archived` is true.
#[tauri::command]
pub fn projects_list(
    db: State<'_, Db>,
    include_archived: Option<bool>,
) -> Result<ProjectsListResult, CommandError> {
    let include_archived = include_archived.unwrap_or(false);
    let projects = db
        .with_connection(|connection| projects::list_projects(connection, include_archived))
        .map_err(database_error)?;
    Ok(ProjectsListResult { projects })
}

/// Creates a project. Names are trimmed to 1-120 characters and unique
/// case-insensitively.
#[tauri::command]
pub fn projects_create(db: State<'_, Db>, name: String) -> Result<ProjectResult, CommandError> {
    let outcome = db
        .with_connection(|connection| Ok(projects::create_project(connection, &name)))
        .map_err(database_error)?;
    let project = outcome.map_err(CommandError::from)?;
    Ok(ProjectResult { project })
}

/// Renames one project under the same name rules as creation.
#[tauri::command]
pub fn projects_rename(
    db: State<'_, Db>,
    id: String,
    name: String,
) -> Result<ProjectResult, CommandError> {
    validate_id(&id, "id")?;

    let outcome = db
        .with_connection(|connection| Ok(projects::rename_project(connection, &id, &name)))
        .map_err(database_error)?;
    let project = outcome.map_err(CommandError::from)?;
    Ok(ProjectResult { project })
}

/// Archives one project: it leaves the default switcher list, its rows and
/// memberships stay.
#[tauri::command]
pub fn projects_archive(db: State<'_, Db>, id: String) -> Result<ProjectResult, CommandError> {
    validate_id(&id, "id")?;

    let outcome = db
        .with_connection(|connection| Ok(projects::archive_project(connection, &id)))
        .map_err(database_error)?;
    let project = outcome.map_err(CommandError::from)?;
    Ok(ProjectResult { project })
}

/// Brings an archived project back into the switcher list.
#[tauri::command]
pub fn projects_unarchive(db: State<'_, Db>, id: String) -> Result<ProjectResult, CommandError> {
    validate_id(&id, "id")?;

    let outcome = db
        .with_connection(|connection| Ok(projects::unarchive_project(connection, &id)))
        .map_err(database_error)?;
    let project = outcome.map_err(CommandError::from)?;
    Ok(ProjectResult { project })
}

/// Adds one paper to a project. Adding twice is a no-op reported as
/// `added: false`, which the UI shows as "Already in project".
#[tauri::command]
pub fn project_sources_add(
    db: State<'_, Db>,
    project_id: String,
    source_id: String,
) -> Result<ProjectMembership, CommandError> {
    validate_id(&project_id, "projectId")?;
    validate_id(&source_id, "sourceId")?;

    let outcome = db
        .with_connection(|connection| {
            Ok(projects::add_project_source(
                connection,
                &project_id,
                &source_id,
            ))
        })
        .map_err(database_error)?;
    outcome.map_err(CommandError::from)
}

/// Removes one paper from a project; an absent membership is a no-op.
#[tauri::command]
pub fn project_sources_remove(
    db: State<'_, Db>,
    project_id: String,
    source_id: String,
) -> Result<ProjectSourceRemoval, CommandError> {
    validate_id(&project_id, "projectId")?;
    validate_id(&source_id, "sourceId")?;

    let outcome = db
        .with_connection(|connection| {
            Ok(projects::remove_project_source(
                connection,
                &project_id,
                &source_id,
            ))
        })
        .map_err(database_error)?;
    outcome.map_err(CommandError::from)
}

/// Lists the live source ids in one project, in the order they joined.
#[tauri::command]
pub fn project_sources_list(
    db: State<'_, Db>,
    project_id: String,
) -> Result<ProjectSourcesResult, CommandError> {
    validate_id(&project_id, "projectId")?;

    let outcome = db
        .with_connection(|connection| Ok(projects::list_project_sources(connection, &project_id)))
        .map_err(database_error)?;
    let source_ids = outcome.map_err(CommandError::from)?;

    Ok(ProjectSourcesResult {
        project_id,
        source_ids,
    })
}

impl From<ProjectError> for CommandError {
    fn from(error: ProjectError) -> Self {
        match error {
            ProjectError::Validation { field, message } => {
                CommandError::validation(message).with_details(json!({ "field": field }))
            }
            ProjectError::NotFound(id) => {
                CommandError::not_found(format!("No project with id {id}."))
            }
            ProjectError::DuplicateName { name } => {
                CommandError::validation(format!("A project named \"{name}\" already exists."))
                    .with_details(json!({ "field": "name" }))
            }
            ProjectError::Db(source) => {
                CommandError::internal("The projects database could not complete the request.")
                    .with_details(json!({ "reason": source.to_string() }))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::ErrorCode;

    #[test]
    fn maps_a_duplicate_name_to_validation_with_the_name_field() {
        let error = CommandError::from(ProjectError::DuplicateName {
            name: "Thesis".to_string(),
        });

        assert_eq!(error.code, ErrorCode::Validation);
        assert_eq!(error.details, Some(json!({ "field": "name" })));
        assert_eq!(error.message, "A project named \"Thesis\" already exists.");
    }

    #[test]
    fn maps_a_missing_project_to_not_found() {
        let error = CommandError::from(ProjectError::NotFound("prj-1".to_string()));

        assert_eq!(error.code, ErrorCode::NotFound);
        assert_eq!(error.message, "No project with id prj-1.");
    }

    #[test]
    fn maps_a_name_validation_error_with_its_field() {
        let error = CommandError::from(ProjectError::Validation {
            field: "name".to_string(),
            message: "A project name is required.".to_string(),
        });

        assert_eq!(error.code, ErrorCode::Validation);
        assert_eq!(error.details, Some(json!({ "field": "name" })));
        assert_eq!(error.message, "A project name is required.");
    }

    #[test]
    fn maps_a_missing_source_to_validation_with_the_source_field() {
        let error = CommandError::from(ProjectError::Validation {
            field: "sourceId".to_string(),
            message: "No live source with id src-1.".to_string(),
        });

        assert_eq!(error.code, ErrorCode::Validation);
        assert_eq!(error.details, Some(json!({ "field": "sourceId" })));
    }

    #[test]
    fn maps_a_database_failure_to_internal() {
        let error = CommandError::from(ProjectError::Db(DbError::Config(
            "disk is full".to_string(),
        )));

        assert_eq!(error.code, ErrorCode::Internal);
        assert_eq!(error.details, Some(json!({ "reason": "disk is full" })));
    }

    #[test]
    fn rejects_a_blank_id_with_the_field() {
        let error = validate_id("   ", "projectId").expect_err("a blank id must be rejected");

        assert_eq!(error.code, ErrorCode::Validation);
        assert_eq!(error.details, Some(json!({ "field": "projectId" })));
        assert!(validate_id("prj-1", "id").is_ok());
    }
}
