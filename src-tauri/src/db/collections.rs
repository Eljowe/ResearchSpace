//! Row access for `collections` and `collection_items`.
//!
//! Collections are a self-tree (`parent_id`) with an unlimited depth; names are
//! unique per parent and compared case-insensitively by
//! `ux_collections_name` (`docs/DATA-MODEL.md` section 2). Membership is a join
//! table, so deleting a collection removes its `collection_items` rows and any
//! child collections (FK cascade) but never touches `sources`.
//!
//! The rules enforced here are mirrored by `src/services/collections.ts`:
//! trimmed names of 1-120 characters, case-insensitive sibling uniqueness, and
//! a cycle guard that refuses to move a collection into itself or a descendant.

use std::collections::HashSet;

use rusqlite::{named_params, Connection, OptionalExtension};
use serde::Serialize;
use thiserror::Error;
use uuid::Uuid;

use super::DbError;

/// Longest accepted collection name. Mirrors the DDL CHECK and
/// `COLLECTION_NAME_MAX_LENGTH` in `src/services/contracts.ts`.
pub const COLLECTION_NAME_MAX_LENGTH: usize = 120;

/// One `collections` row plus its live membership count; mirrors
/// `collectionSchema` in `src/services/contracts.ts`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionRow {
    pub id: String,
    pub name: String,
    pub parent_id: Option<String>,
    pub ord: i64,
    pub item_count: i64,
    pub created_at: String,
}

/// Result of deleting one collection.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionDelete {
    pub id: String,
    /// Memberships removed from the deleted collection itself. Child
    /// collections and their memberships disappear through the FK cascade and
    /// are not counted here.
    pub removed_items: i64,
}

/// Result of adding or removing one membership.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionMembership {
    pub collection_id: String,
    pub source_id: String,
    pub member_count: i64,
}

/// Failures from a collection write. Validation carries the failing field;
/// `DuplicateName` and `Cycle` are separate so the command can explain them.
#[derive(Debug, Error)]
pub enum CollectionError {
    #[error("{message}")]
    Validation { field: String, message: String },
    #[error("no collection with id {0}")]
    NotFound(String),
    #[error("a collection named \"{name}\" already exists here")]
    DuplicateName { name: String },
    #[error("a collection cannot be moved inside itself or a descendant")]
    Cycle,
    #[error(transparent)]
    Db(#[from] DbError),
}

impl From<rusqlite::Error> for CollectionError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Db(DbError::from(error))
    }
}

fn invalid(field: impl Into<String>, message: impl Into<String>) -> CollectionError {
    CollectionError::Validation {
        field: field.into(),
        message: message.into(),
    }
}

/// `item_count` counts live sources only: a soft-deleted paper keeps its
/// membership row until the purge job, but must not appear in a count.
const COLLECTION_COLUMNS: &str = "c.id, c.name, c.parent_id, c.ord, c.created_at,
    (SELECT COUNT(*)
       FROM collection_items i
       JOIN sources s ON s.id = i.source_id
      WHERE i.collection_id = c.id AND s.deleted_at IS NULL) AS item_count";

fn collection_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<CollectionRow> {
    Ok(CollectionRow {
        id: row.get(0)?,
        name: row.get(1)?,
        parent_id: row.get(2)?,
        ord: row.get(3)?,
        created_at: row.get(4)?,
        item_count: row.get(5)?,
    })
}

/// Every collection with its membership count, in tree-sibling order.
///
/// `project_id` scopes the list: unfiled collections (`project_id IS NULL`,
/// including the built-in All papers / Starred / Read later rows) appear under
/// every project, and a set project adds only the collections filed under it.
/// `None` is every collection, the pre-projects behaviour. The filter is a
/// scope, not an authorisation gate, so an archived project's collections stay
/// readable.
pub fn list_collections(
    connection: &Connection,
    project_id: Option<&str>,
) -> Result<Vec<CollectionRow>, DbError> {
    let mut statement = connection.prepare(&format!(
        "SELECT {COLLECTION_COLUMNS}
           FROM collections c
          WHERE (:project_id IS NULL OR c.project_id IS NULL OR c.project_id = :project_id)
          ORDER BY c.ord, c.name COLLATE NOCASE, c.id"
    ))?;
    let collections = statement
        .query_map(
            named_params! { ":project_id": project_id },
            collection_from_row,
        )?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(collections)
}

/// One collection, or `None` when the id does not exist.
pub fn get_collection(
    connection: &Connection,
    id: &str,
) -> Result<Option<CollectionRow>, CollectionError> {
    let collection = connection
        .query_row(
            &format!("SELECT {COLLECTION_COLUMNS} FROM collections c WHERE c.id = :id"),
            named_params! { ":id": id },
            collection_from_row,
        )
        .optional()?;
    Ok(collection)
}

/// Trims and validates a collection name, returning the stored form.
pub fn validate_collection_name(name: &str) -> Result<String, CollectionError> {
    let trimmed = name.trim();
    let length = trimmed.chars().count();

    if length == 0 {
        return Err(invalid("name", "A collection name is required."));
    }
    if length > COLLECTION_NAME_MAX_LENGTH {
        return Err(invalid(
            "name",
            format!("A collection name is limited to {COLLECTION_NAME_MAX_LENGTH} characters."),
        ));
    }

    Ok(trimmed.to_string())
}

fn ensure_collection_exists(connection: &Connection, id: &str) -> Result<(), CollectionError> {
    let exists: Option<String> = connection
        .query_row(
            "SELECT id FROM collections WHERE id = :id",
            named_params! { ":id": id },
            |row| row.get(0),
        )
        .optional()?;
    if exists.is_none() {
        return Err(CollectionError::NotFound(id.to_string()));
    }
    Ok(())
}

fn ensure_source_exists(connection: &Connection, id: &str) -> Result<(), CollectionError> {
    let exists: Option<String> = connection
        .query_row(
            "SELECT id FROM sources WHERE id = :id AND deleted_at IS NULL",
            named_params! { ":id": id },
            |row| row.get(0),
        )
        .optional()?;
    if exists.is_none() {
        // Sources and collections share the not-found vocabulary; the message
        // names the source id so the caller can tell which argument failed.
        return Err(CollectionError::Validation {
            field: "sourceId".to_string(),
            message: format!("No live source with id {id}."),
        });
    }
    Ok(())
}

/// Rejects a name already used by a sibling. `ignore_id` is the collection
/// being renamed or moved, which may keep its own name.
fn ensure_name_available(
    connection: &Connection,
    parent_id: Option<&str>,
    name: &str,
    ignore_id: &str,
) -> Result<(), CollectionError> {
    let clash: Option<String> = connection
        .query_row(
            "SELECT id FROM collections
              WHERE COALESCE(parent_id, '') = COALESCE(:parent_id, '')
                AND name COLLATE NOCASE = :name
                AND id <> :ignore_id
              LIMIT 1",
            named_params! {
                ":parent_id": parent_id,
                ":name": name,
                ":ignore_id": ignore_id,
            },
            |row| row.get(0),
        )
        .optional()?;

    match clash {
        Some(_) => Err(CollectionError::DuplicateName {
            name: name.to_string(),
        }),
        None => Ok(()),
    }
}

fn next_ord(connection: &Connection, parent_id: Option<&str>) -> Result<i64, DbError> {
    let ord: i64 = connection.query_row(
        "SELECT COALESCE(MAX(ord), -1) + 1
           FROM collections
          WHERE COALESCE(parent_id, '') = COALESCE(:parent_id, '')",
        named_params! { ":parent_id": parent_id },
        |row| row.get(0),
    )?;
    Ok(ord)
}

fn now(connection: &Connection) -> Result<String, DbError> {
    let timestamp: String =
        connection.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |row| {
            row.get(0)
        })?;
    Ok(timestamp)
}

/// True when `candidate` is `ancestor` or sits below it in the tree.
///
/// The walk stops at a repeated id, so pre-existing corrupt data cannot make it
/// loop forever.
fn is_descendant(
    connection: &Connection,
    candidate: &str,
    ancestor: &str,
) -> Result<bool, DbError> {
    let mut visited: HashSet<String> = HashSet::new();
    let mut current: Option<String> = Some(candidate.to_string());

    while let Some(id) = current {
        if id == ancestor {
            return Ok(true);
        }
        if !visited.insert(id.clone()) {
            return Ok(false);
        }
        current = connection
            .query_row(
                "SELECT parent_id FROM collections WHERE id = :id",
                named_params! { ":id": id },
                |row| row.get::<_, Option<String>>(0),
            )
            .optional()?
            .flatten();
    }

    Ok(false)
}

/// Creates a collection under `parent_id` (or at the root) and returns it.
/// `project_id` files the new root/child under a project; `None` leaves it
/// unfiled, visible under every project.
pub fn create_collection(
    connection: &Connection,
    parent_id: Option<&str>,
    name: &str,
    project_id: Option<&str>,
) -> Result<CollectionRow, CollectionError> {
    let name = validate_collection_name(name)?;
    let transaction = connection.unchecked_transaction()?;

    if let Some(parent) = parent_id {
        ensure_collection_exists(&transaction, parent)?;
    }
    ensure_name_available(&transaction, parent_id, &name, "")?;

    let id = Uuid::now_v7().to_string();
    let ord = next_ord(&transaction, parent_id)?;
    let created_at = now(&transaction)?;

    transaction.execute(
        "INSERT INTO collections (id, name, parent_id, ord, created_at, project_id)
         VALUES (:id, :name, :parent_id, :ord, :created_at, :project_id)",
        named_params! {
            ":id": id,
            ":name": name,
            ":parent_id": parent_id,
            ":ord": ord,
            ":created_at": created_at,
            ":project_id": project_id,
        },
    )?;

    let row =
        get_collection(&transaction, &id)?.ok_or_else(|| CollectionError::NotFound(id.clone()))?;
    transaction.commit()?;
    Ok(row)
}

/// Renames one collection, keeping its parent and position.
pub fn rename_collection(
    connection: &Connection,
    id: &str,
    name: &str,
) -> Result<CollectionRow, CollectionError> {
    let name = validate_collection_name(name)?;
    let transaction = connection.unchecked_transaction()?;

    let current = get_collection(&transaction, id)?
        .ok_or_else(|| CollectionError::NotFound(id.to_string()))?;
    ensure_name_available(&transaction, current.parent_id.as_deref(), &name, id)?;

    transaction.execute(
        "UPDATE collections SET name = :name WHERE id = :id",
        named_params! { ":name": name, ":id": id },
    )?;

    let row = get_collection(&transaction, id)?
        .ok_or_else(|| CollectionError::NotFound(id.to_string()))?;
    transaction.commit()?;
    Ok(row)
}

/// Moves one collection under `new_parent_id` (or to the root).
///
/// A collection may not become its own descendant: the walk up from the target
/// parent rejects the move before anything is written.
pub fn move_collection(
    connection: &Connection,
    id: &str,
    new_parent_id: Option<&str>,
) -> Result<CollectionRow, CollectionError> {
    let transaction = connection.unchecked_transaction()?;

    let current = get_collection(&transaction, id)?
        .ok_or_else(|| CollectionError::NotFound(id.to_string()))?;

    if new_parent_id == Some(id) {
        return Err(CollectionError::Cycle);
    }
    if let Some(parent) = new_parent_id {
        ensure_collection_exists(&transaction, parent)?;
        if is_descendant(&transaction, parent, id)? {
            return Err(CollectionError::Cycle);
        }
    }
    ensure_name_available(&transaction, new_parent_id, &current.name, id)?;

    let ord = next_ord(&transaction, new_parent_id)?;
    transaction.execute(
        "UPDATE collections
            SET parent_id = :parent_id,
                ord = :ord
          WHERE id = :id",
        named_params! {
            ":parent_id": new_parent_id,
            ":ord": ord,
            ":id": id,
        },
    )?;

    let row = get_collection(&transaction, id)?
        .ok_or_else(|| CollectionError::NotFound(id.to_string()))?;
    transaction.commit()?;
    Ok(row)
}

/// Deletes a collection and its memberships; papers are never touched.
///
/// Child collections go with it through `parent_id ON DELETE CASCADE`, and
/// their membership rows follow their own cascade. `sources` rows keep every
/// paper; only `collection_items` rows disappear.
pub fn delete_collection(
    connection: &Connection,
    id: &str,
) -> Result<CollectionDelete, CollectionError> {
    let transaction = connection.unchecked_transaction()?;
    ensure_collection_exists(&transaction, id)?;

    let removed_items = transaction.execute(
        "DELETE FROM collection_items WHERE collection_id = :id",
        named_params! { ":id": id },
    )? as i64;

    transaction.execute(
        "DELETE FROM collections WHERE id = :id",
        named_params! { ":id": id },
    )?;

    transaction.commit()?;

    Ok(CollectionDelete {
        id: id.to_string(),
        removed_items,
    })
}

fn count_members(connection: &Connection, collection_id: &str) -> Result<i64, DbError> {
    let count: i64 = connection.query_row(
        "SELECT COUNT(*)
           FROM collection_items i
           JOIN sources s ON s.id = i.source_id
          WHERE i.collection_id = :id AND s.deleted_at IS NULL",
        named_params! { ":id": collection_id },
        |row| row.get(0),
    )?;
    Ok(count)
}

/// Adds one paper to a collection. Adding twice is a no-op, not an error.
pub fn add_collection_item(
    connection: &Connection,
    collection_id: &str,
    source_id: &str,
) -> Result<CollectionMembership, CollectionError> {
    let transaction = connection.unchecked_transaction()?;
    ensure_collection_exists(&transaction, collection_id)?;
    ensure_source_exists(&transaction, source_id)?;

    let present: Option<i64> = transaction
        .query_row(
            "SELECT 1 FROM collection_items
              WHERE collection_id = :collection_id AND source_id = :source_id",
            named_params! {
                ":collection_id": collection_id,
                ":source_id": source_id,
            },
            |row| row.get(0),
        )
        .optional()?;

    if present.is_none() {
        let position: i64 = transaction.query_row(
            "SELECT COALESCE(MAX(position), -1) + 1
               FROM collection_items
              WHERE collection_id = :collection_id",
            named_params! { ":collection_id": collection_id },
            |row| row.get(0),
        )?;
        let added_at = now(&transaction)?;
        transaction.execute(
            "INSERT INTO collection_items (collection_id, source_id, position, added_at)
             VALUES (:collection_id, :source_id, :position, :added_at)",
            named_params! {
                ":collection_id": collection_id,
                ":source_id": source_id,
                ":position": position,
                ":added_at": added_at,
            },
        )?;
    }

    let member_count = count_members(&transaction, collection_id)?;
    transaction.commit()?;

    Ok(CollectionMembership {
        collection_id: collection_id.to_string(),
        source_id: source_id.to_string(),
        member_count,
    })
}

/// Removes one paper from a collection. Removing an absent membership succeeds.
pub fn remove_collection_item(
    connection: &Connection,
    collection_id: &str,
    source_id: &str,
) -> Result<CollectionMembership, CollectionError> {
    let transaction = connection.unchecked_transaction()?;
    ensure_collection_exists(&transaction, collection_id)?;

    transaction.execute(
        "DELETE FROM collection_items
          WHERE collection_id = :collection_id AND source_id = :source_id",
        named_params! {
            ":collection_id": collection_id,
            ":source_id": source_id,
        },
    )?;

    let member_count = count_members(&transaction, collection_id)?;
    transaction.commit()?;

    Ok(CollectionMembership {
        collection_id: collection_id.to_string(),
        source_id: source_id.to_string(),
        member_count,
    })
}

/// Live source ids in one collection, in stored order.
pub fn list_collection_members(
    connection: &Connection,
    collection_id: &str,
) -> Result<Vec<String>, CollectionError> {
    ensure_collection_exists(connection, collection_id)?;

    let mut statement = connection.prepare(
        "SELECT i.source_id
           FROM collection_items i
           JOIN sources s ON s.id = i.source_id
          WHERE i.collection_id = :collection_id AND s.deleted_at IS NULL
          ORDER BY i.position, i.added_at, i.source_id",
    )?;
    let ids = statement
        .query_map(named_params! { ":collection_id": collection_id }, |row| {
            row.get::<_, String>(0)
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(ids)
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
                params![id, r#"{"id":"src"}"#, format!("key-{id}"), "A paper"],
            )?;
            Ok(())
        })
        .expect("the source row should insert");
    }

    fn create(db: &Db, parent: Option<&str>, name: &str) -> Result<CollectionRow, CollectionError> {
        db.with_connection(|connection| Ok(create_collection(connection, parent, name, None)))
            .expect("the connection should be available")
    }

    fn list(db: &Db) -> Vec<CollectionRow> {
        list_scoped(db, None)
    }

    fn list_scoped(db: &Db, project: Option<&str>) -> Vec<CollectionRow> {
        db.with_connection(|connection| list_collections(connection, project))
            .expect("the list should succeed")
    }

    fn add(
        db: &Db,
        collection: &str,
        source: &str,
    ) -> Result<CollectionMembership, CollectionError> {
        db.with_connection(|connection| Ok(add_collection_item(connection, collection, source)))
            .expect("the connection should be available")
    }

    fn members(db: &Db, collection: &str) -> Vec<String> {
        db.with_connection(|connection| Ok(list_collection_members(connection, collection)))
            .expect("the connection should be available")
            .expect("the members should be readable")
    }

    #[test]
    fn creates_roots_and_children_with_stable_order_and_counts() {
        let (_temp, db) = open("collections-create");
        insert_source(&db, "src-1");
        insert_source(&db, "src-2");

        let root = create(&db, None, "  Reading queue  ").expect("the root should be created");
        assert_eq!(root.name, "Reading queue");
        assert_eq!(root.parent_id, None);
        assert_eq!(root.item_count, 0);
        assert_eq!(root.ord, 0);
        assert!(!root.created_at.is_empty());

        let second = create(&db, None, "Methods").expect("the second root");
        assert_eq!(second.ord, 1);

        let child = create(&db, Some(&root.id), "Week 1").expect("the child");
        assert_eq!(child.parent_id.as_deref(), Some(root.id.as_str()));
        assert_eq!(child.ord, 0, "ordering is per parent");

        add(&db, &root.id, "src-1").expect("the membership");
        add(&db, &child.id, "src-2").expect("the child membership");

        let rows = list(&db);
        assert_eq!(rows.len(), 3);
        let root_row = rows
            .iter()
            .find(|row| row.id == root.id)
            .expect("the root should be listed");
        assert_eq!(root_row.item_count, 1);
        let child_row = rows
            .iter()
            .find(|row| row.id == child.id)
            .expect("the child should be listed");
        assert_eq!(child_row.item_count, 1);
        assert_eq!(child_row.parent_id.as_deref(), Some(root.id.as_str()));
    }

    #[test]
    fn sibling_names_are_unique_case_insensitively_but_other_parents_are_free() {
        let (_temp, db) = open("collections-unique");
        let root = create(&db, None, "Reading").expect("the root");

        let error = create(&db, None, "reading").expect_err("a duplicate sibling must fail");
        assert!(matches!(error, CollectionError::DuplicateName { ref name } if name == "reading"));

        let child = create(&db, Some(&root.id), "reading").expect("a child may reuse the name");
        assert_eq!(child.parent_id.as_deref(), Some(root.id.as_str()));

        let other = create(&db, None, "Another root").expect("the other root");
        create(&db, Some(&other.id), "reading").expect("a name is unique per parent only");

        let trimmed_duplicate = create(&db, None, "  READING  ");
        assert!(matches!(
            trimmed_duplicate,
            Err(CollectionError::DuplicateName { .. })
        ));
    }

    #[test]
    fn rename_keeps_the_parent_and_rejects_a_sibling_clash() {
        let (_temp, db) = open("collections-rename");
        let parent = create(&db, None, "Parent").expect("the parent");
        let first = create(&db, Some(&parent.id), "First").expect("the first child");
        let second = create(&db, Some(&parent.id), "Second").expect("the second child");

        let renamed = db
            .with_connection(|connection| Ok(rename_collection(connection, &first.id, "Renamed")))
            .expect("the connection should be available")
            .expect("the rename should succeed");
        assert_eq!(renamed.name, "Renamed");
        assert_eq!(renamed.parent_id.as_deref(), Some(parent.id.as_str()));

        let clash = db
            .with_connection(|connection| Ok(rename_collection(connection, &first.id, "second")))
            .expect("the connection should be available");
        assert!(matches!(clash, Err(CollectionError::DuplicateName { .. })));

        // Renaming to its own name (different case) is allowed.
        db.with_connection(|connection| Ok(rename_collection(connection, &second.id, "SECOND")))
            .expect("the connection should be available")
            .expect("a case-only rename of the same row should succeed");

        let error = db
            .with_connection(|connection| Ok(rename_collection(connection, "missing", "x")))
            .expect("the connection should be available")
            .expect_err("a missing collection must fail");
        assert!(matches!(error, CollectionError::NotFound(_)));
    }

    #[test]
    fn move_nests_and_rejects_cycles() {
        let (_temp, db) = open("collections-move");
        let a = create(&db, None, "A").expect("A");
        let b = create(&db, None, "B").expect("B");
        let c = create(&db, Some(&a.id), "C").expect("C");

        // B becomes a child of C.
        let moved = db
            .with_connection(|connection| Ok(move_collection(connection, &b.id, Some(&c.id))))
            .expect("the connection should be available")
            .expect("the move should succeed");
        assert_eq!(moved.parent_id.as_deref(), Some(c.id.as_str()));

        // C cannot move under its own child B.
        let cycle = db
            .with_connection(|connection| Ok(move_collection(connection, &c.id, Some(&b.id))))
            .expect("the connection should be available")
            .expect_err("a cycle must be rejected");
        assert!(matches!(cycle, CollectionError::Cycle));

        // A cannot move under its grandchild B.
        let grandchild = db
            .with_connection(|connection| Ok(move_collection(connection, &a.id, Some(&b.id))))
            .expect("the connection should be available")
            .expect_err("a descendant move must be rejected");
        assert!(matches!(grandchild, CollectionError::Cycle));

        // Nor under itself.
        let itself = db
            .with_connection(|connection| Ok(move_collection(connection, &a.id, Some(&a.id))))
            .expect("the connection should be available")
            .expect_err("self-parenting must be rejected");
        assert!(matches!(itself, CollectionError::Cycle));

        // Moving back to the root is allowed.
        let promoted = db
            .with_connection(|connection| Ok(move_collection(connection, &c.id, None)))
            .expect("the connection should be available")
            .expect("promoting to the root should succeed");
        assert_eq!(promoted.parent_id, None);
    }

    #[test]
    fn move_rejects_a_missing_parent_and_a_sibling_name_clash() {
        let (_temp, db) = open("collections-move-invalid");
        let parent = create(&db, None, "Parent").expect("the parent");
        create(&db, Some(&parent.id), "Taken").expect("the child name");
        let loose = create(&db, None, "Loose").expect("the loose root");

        let missing = db
            .with_connection(|connection| {
                Ok(move_collection(connection, &loose.id, Some("missing")))
            })
            .expect("the connection should be available")
            .expect_err("a missing parent must fail");
        assert!(matches!(missing, CollectionError::NotFound(_)));

        db.with_connection(|connection| {
            Ok(move_collection(connection, &loose.id, Some(&parent.id)))
        })
        .expect("the connection should be available")
        .expect("a free name may join the parent");

        // A root of its own name can still be created (unique per parent), but
        // it cannot join a parent that already holds that name.
        let taken_root = create(&db, None, "TAKEN").expect("the root name is free");
        let clash = db
            .with_connection(|connection| {
                Ok(move_collection(
                    connection,
                    &taken_root.id,
                    Some(&parent.id),
                ))
            })
            .expect("the connection should be available")
            .expect_err("a sibling name clash must be rejected");
        assert!(matches!(clash, CollectionError::DuplicateName { .. }));
    }

    #[test]
    fn deleting_a_collection_keeps_papers_and_clears_membership() {
        let (_temp, db) = open("collections-delete");
        insert_source(&db, "src-1");
        insert_source(&db, "src-2");
        let root = create(&db, None, "Doomed").expect("the root");
        add(&db, &root.id, "src-1").expect("the first membership");
        add(&db, &root.id, "src-2").expect("the second membership");

        let deleted = db
            .with_connection(|connection| Ok(delete_collection(connection, &root.id)))
            .expect("the connection should be available")
            .expect("the delete should succeed");

        assert_eq!(deleted.id, root.id);
        assert_eq!(deleted.removed_items, 2);
        assert!(list(&db).is_empty());

        let (sources, memberships) = db
            .with_connection(|connection| {
                let sources: i64 =
                    connection.query_row("SELECT COUNT(*) FROM sources", [], |row| row.get(0))?;
                let memberships: i64 =
                    connection.query_row("SELECT COUNT(*) FROM collection_items", [], |row| {
                        row.get(0)
                    })?;
                Ok((sources, memberships))
            })
            .expect("the counts should be readable");
        assert_eq!(sources, 2, "papers are kept");
        assert_eq!(memberships, 0, "memberships are removed");

        let error = db
            .with_connection(|connection| Ok(delete_collection(connection, &root.id)))
            .expect("the connection should be available")
            .expect_err("a second delete must fail");
        assert!(matches!(error, CollectionError::NotFound(_)));
    }

    #[test]
    fn deleting_a_parent_takes_its_children_and_their_memberships() {
        let (_temp, db) = open("collections-cascade");
        insert_source(&db, "src-1");
        let root = create(&db, None, "Root").expect("the root");
        let child = create(&db, Some(&root.id), "Child").expect("the child");
        add(&db, &child.id, "src-1").expect("the membership");

        db.with_connection(|connection| Ok(delete_collection(connection, &root.id)))
            .expect("the connection should be available")
            .expect("the delete should succeed");

        assert!(list(&db).is_empty(), "children cascade");
        let sources: i64 = db
            .with_connection(|connection| {
                Ok(connection.query_row("SELECT COUNT(*) FROM sources", [], |row| row.get(0))?)
            })
            .expect("the count should be readable");
        assert_eq!(sources, 1);
        let memberships: i64 = db
            .with_connection(|connection| {
                Ok(
                    connection.query_row("SELECT COUNT(*) FROM collection_items", [], |row| {
                        row.get(0)
                    })?,
                )
            })
            .expect("the count should be readable");
        assert_eq!(memberships, 0);
    }

    #[test]
    fn membership_adds_once_and_lists_in_order() {
        let (_temp, db) = open("collections-members");
        insert_source(&db, "src-1");
        insert_source(&db, "src-2");
        let root = create(&db, None, "Root").expect("the root");

        let first = add(&db, &root.id, "src-2").expect("the first add");
        assert_eq!(first.member_count, 1);
        let again = add(&db, &root.id, "src-2").expect("adding twice is a no-op");
        assert_eq!(again.member_count, 1);
        let second = add(&db, &root.id, "src-1").expect("the second add");
        assert_eq!(second.member_count, 2);

        assert_eq!(members(&db, &root.id), vec!["src-2", "src-1"]);

        let removed = db
            .with_connection(|connection| Ok(remove_collection_item(connection, &root.id, "src-2")))
            .expect("the connection should be available")
            .expect("the removal should succeed");
        assert_eq!(removed.member_count, 1);
        assert_eq!(members(&db, &root.id), vec!["src-1"]);

        // Removing again succeeds and changes nothing.
        let removed_again = db
            .with_connection(|connection| Ok(remove_collection_item(connection, &root.id, "src-2")))
            .expect("the connection should be available")
            .expect("removing an absent membership should succeed");
        assert_eq!(removed_again.member_count, 1);
    }

    #[test]
    fn counts_ignore_soft_deleted_sources_and_membership_lists_them_out() {
        let (_temp, db) = open("collections-counts");
        insert_source(&db, "src-1");
        insert_source(&db, "src-2");
        let root = create(&db, None, "Root").expect("the root");
        add(&db, &root.id, "src-1").expect("the first membership");
        add(&db, &root.id, "src-2").expect("the second membership");

        db.with_connection(|connection| {
            connection.execute(
                "UPDATE sources SET deleted_at = '2026-11-21T10:00:00.000Z' WHERE id = ?1",
                params!["src-2"],
            )?;
            Ok(())
        })
        .expect("the soft delete should succeed");

        let row = list(&db)
            .into_iter()
            .find(|row| row.id == root.id)
            .expect("the root should be listed");
        assert_eq!(row.item_count, 1);
        assert_eq!(members(&db, &root.id), vec!["src-1"]);
    }

    #[test]
    fn validates_names_parents_and_member_ids() {
        let (_temp, db) = open("collections-validation");
        insert_source(&db, "src-1");

        assert!(matches!(
            create(&db, None, "   "),
            Err(CollectionError::Validation { ref field, .. }) if field == "name"
        ));

        let long = "n".repeat(COLLECTION_NAME_MAX_LENGTH + 1);
        assert!(matches!(
            create(&db, None, &long),
            Err(CollectionError::Validation { ref field, .. }) if field == "name"
        ));
        let at_limit = "n".repeat(COLLECTION_NAME_MAX_LENGTH);
        create(&db, None, &at_limit).expect("exactly the limit is accepted");

        assert!(matches!(
            create(&db, Some("missing"), "child"),
            Err(CollectionError::NotFound(_))
        ));

        let root = create(&db, None, "Root").expect("the root");
        assert!(matches!(
            add(&db, &root.id, "missing-source"),
            Err(CollectionError::Validation { ref field, .. }) if field == "sourceId"
        ));
        assert!(matches!(
            add(&db, "missing-collection", "src-1"),
            Err(CollectionError::NotFound(_))
        ));
        assert!(matches!(
            db.with_connection(|connection| Ok(list_collection_members(connection, "missing")))
                .expect("the connection should be available"),
            Err(CollectionError::NotFound(_))
        ));
    }

    #[test]
    fn scopes_the_list_to_unfiled_collections_and_the_selected_project() {
        let (_temp, db) = open("collections-project");
        let shared = create(&db, None, "Shared").expect("the unfiled collection");
        let thesis = create(&db, None, "Thesis reading").expect("the thesis collection");
        let grant = create(&db, None, "Grant reading").expect("the grant collection");

        db.with_connection(|connection| {
            connection.execute(
                "INSERT INTO projects (id, name) VALUES ('prj-1', 'Thesis')",
                [],
            )?;
            connection.execute(
                "INSERT INTO projects (id, name) VALUES ('prj-2', 'Grant')",
                [],
            )?;
            connection.execute(
                "UPDATE collections SET project_id = 'prj-1' WHERE id = ?1",
                params![thesis.id],
            )?;
            connection.execute(
                "UPDATE collections SET project_id = 'prj-2' WHERE id = ?1",
                params![grant.id],
            )?;
            Ok(())
        })
        .expect("the project rows should insert");

        assert_eq!(list(&db).len(), 3, "an absent id is every collection");

        let mut thesis_ids = list_scoped(&db, Some("prj-1"))
            .into_iter()
            .map(|row| row.id)
            .collect::<Vec<_>>();
        thesis_ids.sort();
        let mut expected = vec![shared.id.clone(), thesis.id.clone()];
        expected.sort();
        assert_eq!(
            thesis_ids, expected,
            "an unfiled collection appears under every project"
        );

        // An archived project's collections stay readable: scope is a filter.
        db.with_connection(|connection| {
            connection.execute(
                "UPDATE projects SET archived_at = '2026-11-21T10:00:00.000Z' WHERE id = 'prj-1'",
                [],
            )?;
            Ok(())
        })
        .expect("the archive flag should write");
        let archived = list_scoped(&db, Some("prj-1"));
        assert_eq!(archived.len(), 2);

        // An unknown id keeps only the unfiled rows.
        let unknown = list_scoped(&db, Some("missing"));
        assert_eq!(unknown.len(), 1);
        assert_eq!(unknown[0].id, shared.id);
    }

    #[test]
    fn creates_a_collection_under_a_project_and_scopes_it() {
        let (_temp, db) = open("collections-create-project");
        db.with_connection(|connection| {
            connection.execute(
                "INSERT INTO projects (id, name) VALUES ('prj-1', 'Thesis')",
                [],
            )?;
            Ok(())
        })
        .expect("the project row should insert");

        let shared = create(&db, None, "Shared").expect("the unfiled collection");
        let thesis = db
            .with_connection(|connection| {
                Ok(create_collection(
                    connection,
                    None,
                    "Chapter 1",
                    Some("prj-1"),
                ))
            })
            .expect("the connection should be available")
            .expect("the filed collection should be created");

        let thesis_ids = list_scoped(&db, Some("prj-1"))
            .into_iter()
            .map(|row| row.id)
            .collect::<Vec<_>>();
        let mut expected = vec![shared.id.clone(), thesis.id.clone()];
        expected.sort();
        let mut actual = thesis_ids;
        actual.sort();
        assert_eq!(
            actual, expected,
            "the filed collection lists in its project"
        );
        assert_eq!(list(&db).len(), 2, "an absent scope shows every collection");
    }

    #[test]
    fn trims_names_but_counts_characters_for_the_limit() {
        assert_eq!(
            validate_collection_name("  Spaced  ").expect("the name should validate"),
            "Spaced"
        );
        let two_byte = "é".repeat(COLLECTION_NAME_MAX_LENGTH);
        assert!(validate_collection_name(&two_byte).is_ok());
        let too_long = "é".repeat(COLLECTION_NAME_MAX_LENGTH + 1);
        assert!(validate_collection_name(&too_long).is_err());
    }
}
