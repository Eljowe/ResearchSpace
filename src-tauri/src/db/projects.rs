//! Row access for `projects` and `project_sources`.
//!
//! A project is a v2 scope over an existing library, never a copy: membership is
//! one row in `project_sources`, so a paper may sit in several projects and is
//! never moved. Names are unique case-insensitively by the DDL
//! (`docs/DATA-MODEL.md` "Planned (v2, projects)"), trimmed to 1-120 characters.
//!
//! Archiving is the off-switch. `archive_project` sets `archived_at`; the row,
//! its memberships and every scoped note stay, and only the default switcher
//! list hides it (`list_projects(false)`). Deleting a project is deliberately
//! not offered in v1: the schema keeps `ON DELETE SET NULL` on the scoping
//! columns and `ON DELETE CASCADE` on memberships so a future command can add
//! it without moving data.
//!
//! Scoping columns on `notes`, `collections` and `board_nodes` are read by their
//! own modules; NULL there means "visible in every project", which is also what
//! a v1 database looks like after upgrading. Scoped reads treat the project id
//! as a filter, not an authorisation gate, so rows of an archived project stay
//! readable and `includeArchived` is the only place archive state matters.

use rusqlite::{named_params, Connection, OptionalExtension};
use serde::Serialize;
use thiserror::Error;
use uuid::Uuid;

use super::DbError;

/// Longest accepted project name; mirrors `PROJECT_NAME_MAX_LENGTH` in
/// `src/services/contracts.ts`.
pub const PROJECT_NAME_MAX_LENGTH: usize = 120;

/// One `projects` row plus its live membership count; mirrors `projectSchema`
/// in `src/services/contracts.ts`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRow {
    pub id: String,
    pub name: String,
    /// Live sources only: a soft-deleted paper keeps its membership row until
    /// the purge job, but must not be counted.
    pub source_count: i64,
    pub created_at: String,
    pub updated_at: String,
    pub archived_at: Option<String>,
}

/// Result of adding one paper to a project. `added` is false when the paper was
/// already a member, which the UI reports as "Already in project".
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMembership {
    pub project_id: String,
    pub source_id: String,
    pub added: bool,
    pub source_count: i64,
}

/// Result of removing one paper from a project. Removing an absent membership
/// succeeds with `removed: false`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSourceRemoval {
    pub project_id: String,
    pub source_id: String,
    pub removed: bool,
    pub source_count: i64,
}

/// Failures from a project write. Validation carries the failing field;
/// `DuplicateName` is separate so the command can explain the clash.
#[derive(Debug, Error)]
pub enum ProjectError {
    #[error("{message}")]
    Validation { field: String, message: String },
    #[error("no project with id {0}")]
    NotFound(String),
    #[error("a project named \"{name}\" already exists")]
    DuplicateName { name: String },
    #[error(transparent)]
    Db(#[from] DbError),
}

impl From<rusqlite::Error> for ProjectError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Db(DbError::from(error))
    }
}

fn invalid(field: impl Into<String>, message: impl Into<String>) -> ProjectError {
    ProjectError::Validation {
        field: field.into(),
        message: message.into(),
    }
}

/// `source_count` counts live sources only, matching the library list.
const PROJECT_COLUMNS: &str = "p.id, p.name, p.created_at, p.updated_at, p.archived_at,
    (SELECT COUNT(*)
       FROM project_sources ps
       JOIN sources s ON s.id = ps.source_id
      WHERE ps.project_id = p.id AND s.deleted_at IS NULL) AS source_count";

fn project_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<ProjectRow> {
    Ok(ProjectRow {
        id: row.get(0)?,
        name: row.get(1)?,
        created_at: row.get(2)?,
        updated_at: row.get(3)?,
        archived_at: row.get(4)?,
        source_count: row.get(5)?,
    })
}

fn now(connection: &Connection) -> Result<String, DbError> {
    let timestamp: String =
        connection.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |row| {
            row.get(0)
        })?;
    Ok(timestamp)
}

/// Trims and validates a project name, returning the stored form.
pub fn validate_project_name(name: &str) -> Result<String, ProjectError> {
    let trimmed = name.trim();
    let length = trimmed.chars().count();

    if length == 0 {
        return Err(invalid("name", "A project name is required."));
    }
    if length > PROJECT_NAME_MAX_LENGTH {
        return Err(invalid(
            "name",
            format!("A project name is limited to {PROJECT_NAME_MAX_LENGTH} characters."),
        ));
    }

    Ok(trimmed.to_string())
}

/// Fails with [`ProjectError::NotFound`] unless `id` names a project. Shared by
/// the project membership and export read models, which must not treat an
/// unknown id as an empty scope.
pub(crate) fn ensure_project_exists(connection: &Connection, id: &str) -> Result<(), ProjectError> {
    let exists: Option<String> = connection
        .query_row(
            "SELECT id FROM projects WHERE id = :id",
            named_params! { ":id": id },
            |row| row.get(0),
        )
        .optional()?;
    if exists.is_none() {
        return Err(ProjectError::NotFound(id.to_string()));
    }
    Ok(())
}

fn ensure_source_exists(connection: &Connection, id: &str) -> Result<(), ProjectError> {
    let exists: Option<String> = connection
        .query_row(
            "SELECT id FROM sources WHERE id = :id AND deleted_at IS NULL",
            named_params! { ":id": id },
            |row| row.get(0),
        )
        .optional()?;
    if exists.is_none() {
        // Sources and projects share the not-found vocabulary; the message names
        // the source id and the field so the caller can tell which failed.
        return Err(ProjectError::Validation {
            field: "sourceId".to_string(),
            message: format!("No live source with id {id}."),
        });
    }
    Ok(())
}

/// Rejects a name already used by another project, case-insensitively.
/// `ignore_id` is the project being renamed, which may keep its own name.
fn ensure_name_available(
    connection: &Connection,
    name: &str,
    ignore_id: &str,
) -> Result<(), ProjectError> {
    let clash: Option<String> = connection
        .query_row(
            "SELECT id FROM projects
              WHERE name COLLATE NOCASE = :name AND id <> :ignore_id
              LIMIT 1",
            named_params! { ":name": name, ":ignore_id": ignore_id },
            |row| row.get(0),
        )
        .optional()?;

    match clash {
        Some(_) => Err(ProjectError::DuplicateName {
            name: name.to_string(),
        }),
        None => Ok(()),
    }
}

/// One project, or `None` when the id does not exist.
pub fn get_project(connection: &Connection, id: &str) -> Result<Option<ProjectRow>, ProjectError> {
    let project = connection
        .query_row(
            &format!("SELECT {PROJECT_COLUMNS} FROM projects p WHERE p.id = :id"),
            named_params! { ":id": id },
            project_from_row,
        )
        .optional()?;
    Ok(project)
}

/// Every project in name order. Archived rows are included only on request.
///
/// Ordering is case-insensitive with `id` as the tiebreak, so the list never
/// jumps between two names that differ only in case (which the unique index
/// already forbids).
pub fn list_projects(
    connection: &Connection,
    include_archived: bool,
) -> Result<Vec<ProjectRow>, DbError> {
    let mut statement = connection.prepare(&format!(
        "SELECT {PROJECT_COLUMNS}
           FROM projects p
          WHERE (:include_archived <> 0 OR p.archived_at IS NULL)
          ORDER BY p.name COLLATE NOCASE, p.id"
    ))?;
    let projects = statement
        .query_map(
            named_params! {
                ":include_archived": if include_archived { 1_i64 } else { 0_i64 },
            },
            project_from_row,
        )?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(projects)
}

/// Creates a project and returns it.
pub fn create_project(connection: &Connection, name: &str) -> Result<ProjectRow, ProjectError> {
    let name = validate_project_name(name)?;
    let transaction = connection.unchecked_transaction()?;

    ensure_name_available(&transaction, &name, "")?;

    let id = Uuid::now_v7().to_string();
    let timestamp = now(&transaction)?;
    transaction.execute(
        "INSERT INTO projects (id, name, created_at, updated_at)
         VALUES (:id, :name, :created_at, :updated_at)",
        named_params! {
            ":id": id,
            ":name": name,
            ":created_at": timestamp,
            ":updated_at": timestamp,
        },
    )?;

    let row = get_project(&transaction, &id)?.ok_or_else(|| ProjectError::NotFound(id.clone()))?;
    transaction.commit()?;
    Ok(row)
}

/// Renames one project. Archived projects may be renamed: the name is not part
/// of the scope, only of the switcher.
pub fn rename_project(
    connection: &Connection,
    id: &str,
    name: &str,
) -> Result<ProjectRow, ProjectError> {
    let name = validate_project_name(name)?;
    let transaction = connection.unchecked_transaction()?;

    ensure_project_exists(&transaction, id)?;
    ensure_name_available(&transaction, &name, id)?;

    let timestamp = now(&transaction)?;
    transaction.execute(
        "UPDATE projects
            SET name = :name,
                updated_at = :updated_at
          WHERE id = :id",
        named_params! { ":name": name, ":updated_at": timestamp, ":id": id },
    )?;

    let row =
        get_project(&transaction, id)?.ok_or_else(|| ProjectError::NotFound(id.to_string()))?;
    transaction.commit()?;
    Ok(row)
}

/// Archives a project. Idempotent: an already-archived project keeps its
/// original `archived_at`.
pub fn archive_project(connection: &Connection, id: &str) -> Result<ProjectRow, ProjectError> {
    let transaction = connection.unchecked_transaction()?;
    ensure_project_exists(&transaction, id)?;

    transaction.execute(
        "UPDATE projects
            SET archived_at = COALESCE(archived_at, strftime('%Y-%m-%dT%H:%M:%fZ','now')),
                updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE id = :id",
        named_params! { ":id": id },
    )?;

    let row =
        get_project(&transaction, id)?.ok_or_else(|| ProjectError::NotFound(id.to_string()))?;
    transaction.commit()?;
    Ok(row)
}

/// Brings an archived project back into the switcher list. A live project is
/// returned unchanged.
pub fn unarchive_project(connection: &Connection, id: &str) -> Result<ProjectRow, ProjectError> {
    let transaction = connection.unchecked_transaction()?;
    ensure_project_exists(&transaction, id)?;

    transaction.execute(
        "UPDATE projects
            SET archived_at = NULL,
                updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
          WHERE id = :id",
        named_params! { ":id": id },
    )?;

    let row =
        get_project(&transaction, id)?.ok_or_else(|| ProjectError::NotFound(id.to_string()))?;
    transaction.commit()?;
    Ok(row)
}

fn count_members(connection: &Connection, project_id: &str) -> Result<i64, DbError> {
    let count: i64 = connection.query_row(
        "SELECT COUNT(*)
           FROM project_sources ps
           JOIN sources s ON s.id = ps.source_id
          WHERE ps.project_id = :id AND s.deleted_at IS NULL",
        named_params! { ":id": project_id },
        |row| row.get(0),
    )?;
    Ok(count)
}

/// Adds one paper to a project. Adding twice is a no-op, not an error; `added`
/// reports which happened.
pub fn add_project_source(
    connection: &Connection,
    project_id: &str,
    source_id: &str,
) -> Result<ProjectMembership, ProjectError> {
    let transaction = connection.unchecked_transaction()?;
    ensure_project_exists(&transaction, project_id)?;
    ensure_source_exists(&transaction, source_id)?;

    let added = transaction.execute(
        "INSERT OR IGNORE INTO project_sources (project_id, source_id)
         VALUES (:project_id, :source_id)",
        named_params! {
            ":project_id": project_id,
            ":source_id": source_id,
        },
    )? > 0;

    let source_count = count_members(&transaction, project_id)?;
    transaction.commit()?;

    Ok(ProjectMembership {
        project_id: project_id.to_string(),
        source_id: source_id.to_string(),
        added,
        source_count,
    })
}

/// Removes one paper from a project. Removing an absent membership succeeds.
pub fn remove_project_source(
    connection: &Connection,
    project_id: &str,
    source_id: &str,
) -> Result<ProjectSourceRemoval, ProjectError> {
    let transaction = connection.unchecked_transaction()?;
    ensure_project_exists(&transaction, project_id)?;

    let removed = transaction.execute(
        "DELETE FROM project_sources
          WHERE project_id = :project_id AND source_id = :source_id",
        named_params! {
            ":project_id": project_id,
            ":source_id": source_id,
        },
    )? > 0;

    let source_count = count_members(&transaction, project_id)?;
    transaction.commit()?;

    Ok(ProjectSourceRemoval {
        project_id: project_id.to_string(),
        source_id: source_id.to_string(),
        removed,
        source_count,
    })
}

/// Live source ids in one project, in the order they joined.
pub fn list_project_sources(
    connection: &Connection,
    project_id: &str,
) -> Result<Vec<String>, ProjectError> {
    ensure_project_exists(connection, project_id)?;

    let mut statement = connection.prepare(
        "SELECT ps.source_id
           FROM project_sources ps
           JOIN sources s ON s.id = ps.source_id
          WHERE ps.project_id = :project_id AND s.deleted_at IS NULL
          ORDER BY ps.added_at, ps.source_id",
    )?;
    let ids = statement
        .query_map(named_params! { ":project_id": project_id }, |row| {
            row.get::<_, String>(0)
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(ids)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::migrate::MIGRATIONS;
    use crate::db::{Db, Migration, DB_FILE_NAME};
    use crate::testing::TempDir;
    use rusqlite::params;

    const PROJECTS_SQL: &str = include_str!("../../migrations/0002_projects.sql");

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
                params![id, r#"{"id":"src"}"#, format!("key-{id}"), "A paper"],
            )?;
            Ok(())
        })
        .expect("the source row should insert");
    }

    fn create(db: &Db, name: &str) -> Result<ProjectRow, ProjectError> {
        db.with_connection(|connection| Ok(create_project(connection, name)))
            .expect("the connection should be available")
    }

    fn list(db: &Db, include_archived: bool) -> Vec<ProjectRow> {
        db.with_connection(|connection| list_projects(connection, include_archived))
            .expect("the list should succeed")
    }

    fn add(db: &Db, project: &str, source: &str) -> Result<ProjectMembership, ProjectError> {
        db.with_connection(|connection| Ok(add_project_source(connection, project, source)))
            .expect("the connection should be available")
    }

    fn members(db: &Db, project: &str) -> Vec<String> {
        db.with_connection(|connection| Ok(list_project_sources(connection, project)))
            .expect("the connection should be available")
            .expect("the members should be readable")
    }

    #[test]
    fn creates_trimmed_projects_that_list_in_name_order_with_live_counts() {
        let (_temp, db) = open("projects-create");
        insert_source(&db, "src-1");
        insert_source(&db, "src-2");

        let thesis = create(&db, "  Thesis  ").expect("the project should be created");
        assert_eq!(thesis.name, "Thesis");
        assert_eq!(thesis.source_count, 0);
        assert_eq!(thesis.archived_at, None);
        assert!(!thesis.created_at.is_empty());
        let parsed = Uuid::parse_str(&thesis.id).expect("the id should be a UUID");
        assert_eq!(parsed.get_version_num(), 7);

        create(&db, "alpha grant").expect("the second project");
        create(&db, "Methods").expect("the third project");

        let names = list(&db, false)
            .into_iter()
            .map(|row| row.name)
            .collect::<Vec<_>>();
        assert_eq!(names, vec!["alpha grant", "Methods", "Thesis"]);

        add(&db, &thesis.id, "src-1").expect("the first membership");
        add(&db, &thesis.id, "src-2").expect("the second membership");

        let reloaded = db
            .with_connection(|connection| Ok(get_project(connection, &thesis.id)))
            .expect("the connection should be available")
            .expect("the lookup should succeed")
            .expect("the project should exist");
        assert_eq!(reloaded.source_count, 2);
    }

    #[test]
    fn rejects_a_case_insensitive_duplicate_on_create_and_rename() {
        let (_temp, db) = open("projects-unique");
        let thesis = create(&db, "Thesis").expect("the project");

        let duplicate = create(&db, "thesis").expect_err("the duplicate must be rejected");
        assert!(matches!(duplicate, ProjectError::DuplicateName { ref name } if name == "thesis"));

        let trimmed = create(&db, "  THESIS  ");
        assert!(matches!(trimmed, Err(ProjectError::DuplicateName { .. })));

        let other = create(&db, "Grant").expect("the other project");
        let rename = db
            .with_connection(|connection| Ok(rename_project(connection, &other.id, "thesis")))
            .expect("the connection should be available")
            .expect_err("a rename onto an existing name must fail");
        assert!(matches!(rename, ProjectError::DuplicateName { .. }));

        // Renaming to its own name in another case is allowed.
        db.with_connection(|connection| Ok(rename_project(connection, &thesis.id, "THESIS")))
            .expect("the connection should be available")
            .expect("a case-only rename of the same row should succeed");

        let renamed = db
            .with_connection(|connection| Ok(rename_project(connection, &other.id, "Grant 2027")))
            .expect("the connection should be available")
            .expect("the rename should succeed");
        assert_eq!(renamed.name, "Grant 2027");
        assert_eq!(renamed.id, other.id);
    }

    #[test]
    fn archiving_hides_the_list_row_and_unarchiving_restores_it() {
        let (_temp, db) = open("projects-archive");
        insert_source(&db, "src-1");
        let project = create(&db, "Thesis").expect("the project");
        add(&db, &project.id, "src-1").expect("the membership");

        let archived = db
            .with_connection(|connection| Ok(archive_project(connection, &project.id)))
            .expect("the connection should be available")
            .expect("the archive should succeed");
        assert!(archived.archived_at.is_some());
        assert_eq!(archived.source_count, 1, "memberships are kept");

        assert!(
            list(&db, false).is_empty(),
            "archived leaves the default list"
        );
        let with_archived = list(&db, true);
        assert_eq!(with_archived.len(), 1);
        assert_eq!(with_archived[0].id, project.id);
        assert_eq!(members(&db, &project.id), vec!["src-1"]);

        // Archiving twice keeps the original timestamp.
        let again = db
            .with_connection(|connection| Ok(archive_project(connection, &project.id)))
            .expect("the connection should be available")
            .expect("the second archive should succeed");
        assert_eq!(again.archived_at, archived.archived_at);

        let restored = db
            .with_connection(|connection| Ok(unarchive_project(connection, &project.id)))
            .expect("the connection should be available")
            .expect("the unarchive should succeed");
        assert_eq!(restored.archived_at, None);
        assert_eq!(list(&db, false).len(), 1);
    }

    #[test]
    fn archive_state_and_memberships_survive_a_reopen() {
        let temp = TempDir::new("projects-reopen");
        let path = temp.join(DB_FILE_NAME);

        let project_id = {
            let db = Db::open(&path).expect("the database should open");
            insert_source(&db, "src-1");
            let project = create(&db, "Thesis").expect("the project");
            add(&db, &project.id, "src-1").expect("the membership");
            db.with_connection(|connection| Ok(archive_project(connection, &project.id)))
                .expect("the connection should be available")
                .expect("the archive should succeed");
            project.id
        };

        let reopened = Db::open(&path).expect("the second open should succeed");
        let rows = list(&reopened, true);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, project_id);
        assert!(rows[0].archived_at.is_some(), "the archive flag survives");
        assert_eq!(rows[0].source_count, 1, "the membership survives");
        assert!(list(&reopened, false).is_empty());
    }

    #[test]
    fn membership_is_idempotent_and_counts_live_sources() {
        let (_temp, db) = open("projects-members");
        insert_source(&db, "src-1");
        insert_source(&db, "src-2");
        let project = create(&db, "Thesis").expect("the project");

        let first = add(&db, &project.id, "src-1").expect("the first add");
        assert!(first.added);
        assert_eq!(first.source_count, 1);

        let again = add(&db, &project.id, "src-1").expect("adding twice is a no-op");
        assert!(!again.added);
        assert_eq!(again.source_count, 1);

        let second = add(&db, &project.id, "src-2").expect("the second add");
        assert_eq!(second.source_count, 2);
        assert_eq!(members(&db, &project.id), vec!["src-1", "src-2"]);

        // One paper can be in several projects without copying.
        let other = create(&db, "Grant").expect("the other project");
        add(&db, &other.id, "src-1").expect("the shared membership");
        assert_eq!(members(&db, &other.id), vec!["src-1"]);

        let removed = db
            .with_connection(|connection| {
                Ok(remove_project_source(connection, &project.id, "src-1"))
            })
            .expect("the connection should be available")
            .expect("the removal should succeed");
        assert!(removed.removed);
        assert_eq!(removed.source_count, 1);
        assert_eq!(members(&db, &project.id), vec!["src-2"]);

        let removed_again = db
            .with_connection(|connection| {
                Ok(remove_project_source(connection, &project.id, "src-1"))
            })
            .expect("the connection should be available")
            .expect("removing an absent membership should succeed");
        assert!(!removed_again.removed);
        assert_eq!(removed_again.source_count, 1);

        // Soft-deleted papers drop out of the count and the member list.
        db.with_connection(|connection| {
            connection.execute(
                "UPDATE sources SET deleted_at = '2026-11-21T10:00:00.000Z' WHERE id = 'src-2'",
                [],
            )?;
            Ok(())
        })
        .expect("the soft delete should succeed");
        let reloaded = db
            .with_connection(|connection| Ok(get_project(connection, &project.id)))
            .expect("the connection should be available")
            .expect("the lookup should succeed")
            .expect("the project should exist");
        assert_eq!(reloaded.source_count, 0);
        assert!(members(&db, &project.id).is_empty());
    }

    #[test]
    fn deleting_a_source_removes_its_memberships() {
        let (_temp, db) = open("projects-source-delete");
        insert_source(&db, "src-1");
        let project = create(&db, "Thesis").expect("the project");
        add(&db, &project.id, "src-1").expect("the membership");

        db.with_connection(|connection| {
            connection.execute("DELETE FROM sources WHERE id = 'src-1'", [])?;
            Ok(())
        })
        .expect("the hard delete should succeed");

        let memberships: i64 = db
            .with_connection(|connection| {
                Ok(connection
                    .query_row("SELECT COUNT(*) FROM project_sources", [], |row| row.get(0))?)
            })
            .expect("the count should be readable");
        assert_eq!(memberships, 0, "the FK cascade removes the membership");
        assert_eq!(list(&db, true).len(), 1, "the project itself stays");
    }

    #[test]
    fn deleting_a_project_files_its_scoped_rows_back_under_all_projects() {
        let (_temp, db) = open("projects-delete-scope");
        insert_source(&db, "src-1");
        let project = create(&db, "Thesis").expect("the project");
        add(&db, &project.id, "src-1").expect("the membership");

        db.with_connection(|connection| {
            connection.execute(
                "INSERT INTO notes (id, title, body_md, project_id) VALUES ('note-1', 'n', 'b', ?1)",
                params![project.id],
            )?;
            connection.execute(
                "INSERT INTO collections (id, name, project_id) VALUES ('col-1', 'c', ?1)",
                params![project.id],
            )?;
            connection.execute(
                "INSERT INTO board_nodes (id, kind, x, y, project_id)
                 VALUES ('node-1', 'text', 0, 0, ?1)",
                params![project.id],
            )?;
            Ok(())
        })
        .expect("the scoped rows should insert");

        db.with_connection(|connection| {
            connection.execute("DELETE FROM projects WHERE id = ?1", params![project.id])?;
            Ok(())
        })
        .expect("the project delete should succeed");

        let (memberships, note_project, collection_project, node_project) = db
            .with_connection(|connection| {
                let memberships: i64 =
                    connection
                        .query_row("SELECT COUNT(*) FROM project_sources", [], |row| row.get(0))?;
                let note_project = connection.query_row(
                    "SELECT project_id FROM notes WHERE id = 'note-1'",
                    [],
                    |row| row.get::<_, Option<String>>(0),
                )?;
                let collection_project = connection.query_row(
                    "SELECT project_id FROM collections WHERE id = 'col-1'",
                    [],
                    |row| row.get::<_, Option<String>>(0),
                )?;
                let node_project = connection.query_row(
                    "SELECT project_id FROM board_nodes WHERE id = 'node-1'",
                    [],
                    |row| row.get::<_, Option<String>>(0),
                )?;
                Ok((memberships, note_project, collection_project, node_project))
            })
            .expect("the rows should be readable");

        assert_eq!(memberships, 0, "memberships cascade");
        assert_eq!(note_project, None, "ON DELETE SET NULL keeps the note");
        assert_eq!(collection_project, None);
        assert_eq!(node_project, None);
    }

    #[test]
    fn validates_names_ids_and_member_ids() {
        let (_temp, db) = open("projects-validation");
        insert_source(&db, "src-1");

        assert!(matches!(
            create(&db, "   "),
            Err(ProjectError::Validation { ref field, .. }) if field == "name"
        ));

        let long = "n".repeat(PROJECT_NAME_MAX_LENGTH + 1);
        assert!(matches!(
            create(&db, &long),
            Err(ProjectError::Validation { ref field, .. }) if field == "name"
        ));
        create(&db, &"n".repeat(PROJECT_NAME_MAX_LENGTH)).expect("exactly the limit is accepted");

        let project = create(&db, "Thesis").expect("the project");
        assert!(matches!(
            add(&db, &project.id, "missing-source"),
            Err(ProjectError::Validation { ref field, .. }) if field == "sourceId"
        ));
        assert!(matches!(
            add(&db, "missing-project", "src-1"),
            Err(ProjectError::NotFound(_))
        ));
        assert!(matches!(
            db.with_connection(|connection| Ok(list_project_sources(connection, "missing")))
                .expect("the connection should be available"),
            Err(ProjectError::NotFound(_))
        ));
        assert!(matches!(
            db.with_connection(|connection| Ok(rename_project(connection, "missing", "x")))
                .expect("the connection should be available"),
            Err(ProjectError::NotFound(_))
        ));
        assert!(matches!(
            db.with_connection(|connection| Ok(archive_project(connection, "missing")))
                .expect("the connection should be available"),
            Err(ProjectError::NotFound(_))
        ));
        assert!(matches!(
            db.with_connection(|connection| Ok(unarchive_project(connection, "missing")))
                .expect("the connection should be available"),
            Err(ProjectError::NotFound(_))
        ));
        assert!(matches!(
            db.with_connection(|connection| Ok(remove_project_source(
                connection, "missing", "src-1"
            )))
            .expect("the connection should be available"),
            Err(ProjectError::NotFound(_))
        ));
    }

    #[test]
    fn trims_names_but_counts_characters_for_the_limit() {
        assert_eq!(
            validate_project_name("  Spaced  ").expect("the name should validate"),
            "Spaced"
        );
        let two_byte = "é".repeat(PROJECT_NAME_MAX_LENGTH);
        assert!(validate_project_name(&two_byte).is_ok());
        let too_long = "é".repeat(PROJECT_NAME_MAX_LENGTH + 1);
        assert!(validate_project_name(&too_long).is_err());
    }

    #[test]
    fn upgrades_a_v1_database_and_files_existing_rows_under_all_projects() {
        let temp = TempDir::new("projects-upgrade");
        let path = temp.join(DB_FILE_NAME);

        // A v1 library: one paper, one note, one collection, one board node.
        {
            let v1 = Db::open_with_migrations(&path, &[MIGRATIONS[0]])
                .expect("the v1 database should open");
            assert_eq!(v1.schema_version().expect("user_version"), 1);
            v1.with_connection(|connection| {
                connection.execute(
                    "INSERT INTO sources (id, csl_json, cite_key, title)
                     VALUES ('src-1', '{\"id\":\"src-1\"}', 'doe2024', 'A paper')",
                    [],
                )?;
                connection.execute(
                    "INSERT INTO notes (id, title, body_md) VALUES ('note-1', 'Reading', 'Body')",
                    [],
                )?;
                connection.execute(
                    "INSERT INTO collections (id, name) VALUES ('col-1', 'Chapter')",
                    [],
                )?;
                connection.execute(
                    "INSERT INTO board_nodes (id, kind, x, y) VALUES ('node-1', 'text', 10, 20)",
                    [],
                )?;
                Ok(())
            })
            .expect("the v1 rows should insert");
        }

        let upgraded = Db::open(&path).expect("the v1 database should upgrade");
        assert_eq!(upgraded.schema_version().expect("user_version"), 3);

        upgraded
            .with_connection(|connection| {
                let versions = {
                    let mut statement = connection
                        .prepare("SELECT version, name FROM schema_migrations ORDER BY version")?;
                    let rows = statement
                        .query_map([], |row| {
                            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
                        })?
                        .collect::<Result<Vec<_>, _>>()?;
                    rows
                };
                assert_eq!(
                    versions,
                    vec![
                        (1, "init".to_string()),
                        (2, "projects".to_string()),
                        (3, "board".to_string())
                    ]
                );

                let (note_project, collection_project, node_project) = (
                    connection.query_row(
                        "SELECT project_id FROM notes WHERE id = 'note-1'",
                        [],
                        |row| row.get::<_, Option<String>>(0),
                    )?,
                    connection.query_row(
                        "SELECT project_id FROM collections WHERE id = 'col-1'",
                        [],
                        |row| row.get::<_, Option<String>>(0),
                    )?,
                    connection.query_row(
                        "SELECT project_id FROM board_nodes WHERE id = 'node-1'",
                        [],
                        |row| row.get::<_, Option<String>>(0),
                    )?,
                );
                assert_eq!(note_project, None, "a v1 note is visible in every project");
                assert_eq!(collection_project, None);
                assert_eq!(node_project, None);
                assert_eq!(
                    connection.query_row("SELECT COUNT(*) FROM sources", [], |row| {
                        row.get::<_, i64>(0)
                    })?,
                    1,
                    "the library rows are untouched"
                );
                Ok(())
            })
            .expect("the upgraded database should be readable");

        // Set and clear round-trip through the new column.
        let project = create(&upgraded, "Thesis").expect("the project");
        upgraded
            .with_connection(|connection| {
                connection.execute(
                    "UPDATE notes SET project_id = ?1 WHERE id = 'note-1'",
                    params![project.id],
                )?;
                Ok(())
            })
            .expect("the project assignment should write");
        let scoped: Option<String> = upgraded
            .with_connection(|connection| {
                Ok(connection.query_row(
                    "SELECT project_id FROM notes WHERE id = 'note-1'",
                    [],
                    |row| row.get(0),
                )?)
            })
            .expect("the scoped note should be readable");
        assert_eq!(scoped.as_deref(), Some(project.id.as_str()));

        upgraded
            .with_connection(|connection| {
                connection.execute("UPDATE notes SET project_id = NULL WHERE id = 'note-1'", [])?;
                Ok(())
            })
            .expect("the project assignment should clear");
        let cleared: Option<String> = upgraded
            .with_connection(|connection| {
                Ok(connection.query_row(
                    "SELECT project_id FROM notes WHERE id = 'note-1'",
                    [],
                    |row| row.get(0),
                )?)
            })
            .expect("the cleared note should be readable");
        assert_eq!(cleared, None);
    }

    #[test]
    fn a_failing_projects_migration_rolls_back_the_whole_upgrade() {
        let temp = TempDir::new("projects-rollback");
        let path = temp.join(DB_FILE_NAME);

        {
            let v1 = Db::open_with_migrations(&path, &[MIGRATIONS[0]])
                .expect("the v1 database should open");
            v1.with_connection(|connection| {
                connection.execute(
                    "INSERT INTO notes (id, title, body_md) VALUES ('note-1', 'Reading', 'Body')",
                    [],
                )?;
                Ok(())
            })
            .expect("the v1 row should insert");
        }

        let broken_sql: &'static str = Box::leak(
            format!("{PROJECTS_SQL}\nINSERT INTO missing_table (id) VALUES ('x');")
                .into_boxed_str(),
        );
        let broken = [
            MIGRATIONS[0],
            Migration {
                version: 2,
                name: "projects",
                sql: broken_sql,
            },
        ];

        let error = match Db::open_with_migrations(&path, &broken) {
            Ok(_) => panic!("the broken migration should fail"),
            Err(error) => error,
        };
        assert!(
            matches!(error, DbError::Sqlite(_)),
            "unexpected error: {error}"
        );

        let reopened = Db::open_with_migrations(&path, &[MIGRATIONS[0]])
            .expect("the v1 database should reopen");
        assert_eq!(reopened.schema_version().expect("user_version"), 1);
        reopened
            .with_connection(|connection| {
                let projects_table: i64 = connection.query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('projects', 'project_sources')",
                    [],
                    |row| row.get(0),
                )?;
                assert_eq!(projects_table, 0, "no half-written table survives");
                let notes: i64 =
                    connection.query_row("SELECT COUNT(*) FROM notes", [], |row| row.get(0))?;
                assert_eq!(notes, 1, "the v1 row survives the rollback");
                Ok(())
            })
            .expect("the v1 database should be readable");
    }
}
