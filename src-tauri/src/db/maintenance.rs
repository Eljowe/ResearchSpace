//! Maintenance queries for purging soft-deleted sources.
//!
//! `source_delete` only writes `sources.deleted_at`; the row, its `sources/<id>/`
//! tree and every dependent row stay until the user purges them
//! (`docs/DATA-MODEL.md`, "Deletion and retention"). The two queries here are the
//! database half of that purge: what is waiting, and the row delete whose
//! `ON DELETE CASCADE` foreign keys remove anchors, annotations, briefs,
//! sections, `source_files`, project memberships and board nodes.

use rusqlite::{named_params, Connection};

use super::DbError;

/// Ids of every soft-deleted source, ordered by id.
pub fn list_deleted_source_ids(connection: &Connection) -> Result<Vec<String>, DbError> {
    let mut statement =
        connection.prepare("SELECT id FROM sources WHERE deleted_at IS NOT NULL ORDER BY id")?;
    let ids = statement
        .query_map([], |row| row.get(0))?
        .collect::<Result<Vec<String>, _>>()?;
    Ok(ids)
}

/// Stored paths that a live source still references under `prefix`.
///
/// Purge uses this before removing one source's directory: a merged-away or
/// repaired paper's bytes may still be named by a live row, and deleting them
/// would destroy a paper the library still shows.
pub fn live_file_refs(connection: &Connection, prefix: &str) -> Result<Vec<String>, DbError> {
    let mut statement = connection.prepare(
        "SELECT f.rel_path
           FROM source_files f
           JOIN sources s ON s.id = f.source_id
          WHERE s.deleted_at IS NULL
            AND substr(f.rel_path, 1, length(:prefix)) = :prefix
          ORDER BY f.rel_path",
    )?;
    let paths = statement
        .query_map(named_params! { ":prefix": prefix }, |row| row.get(0))?
        .collect::<Result<Vec<String>, _>>()?;
    Ok(paths)
}

/// Deletes one `sources` row; dependents cascade.
///
/// Returns whether a row went, so a purge can tell a deleted source from one
/// another sweep (or the user) removed first.
pub fn delete_source_row(connection: &Connection, source_id: &str) -> Result<bool, DbError> {
    let deleted = connection.execute(
        "DELETE FROM sources WHERE id = :id",
        named_params! { ":id": source_id },
    )?;
    Ok(deleted > 0)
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
                params![
                    id,
                    format!(r#"{{"id":"{id}"}}"#),
                    format!("key-{id}"),
                    "A paper"
                ],
            )?;
            Ok(())
        })
        .expect("the source row should insert");
    }

    fn soft_delete(db: &Db, id: &str) {
        db.with_connection(|connection| {
            connection.execute(
                "UPDATE sources
                    SET deleted_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
                  WHERE id = ?1",
                params![id],
            )?;
            Ok(())
        })
        .expect("the soft delete should succeed");
    }

    fn count(db: &Db, sql: &str, id: &str) -> i64 {
        db.with_connection(|connection| {
            Ok(connection.query_row(sql, params![id], |row| row.get(0))?)
        })
        .expect("the count should run")
    }

    #[test]
    fn lists_exactly_the_soft_deleted_ids_in_order() {
        let (_temp, db) = open("maintenance-list-deleted");
        for id in ["src-3", "src-1", "src-2"] {
            insert_source(&db, id);
        }
        soft_delete(&db, "src-3");
        soft_delete(&db, "src-1");

        let listed = db
            .with_connection(list_deleted_source_ids)
            .expect("the deleted ids should be readable");

        assert_eq!(listed, vec!["src-1".to_string(), "src-3".to_string()]);
    }

    #[test]
    fn deleting_a_row_cascades_and_leaves_a_live_source_alone() {
        let (_temp, db) = open("maintenance-delete-row");
        insert_source(&db, "src-1");
        insert_source(&db, "src-2");
        db.with_connection(|connection| {
            connection.execute(
                "INSERT INTO anchors (id, source_id, owner_kind, owner_id, quote, method)
                 VALUES ('anchor-1', 'src-1', 'annotation', 'ann-1', 'a quote', 'exact')",
                [],
            )?;
            connection.execute(
                "INSERT INTO anchors (id, source_id, owner_kind, owner_id, quote, method)
                 VALUES ('anchor-2', 'src-2', 'annotation', 'ann-2', 'another quote', 'exact')",
                [],
            )?;
            Ok(())
        })
        .expect("the anchors should insert");

        soft_delete(&db, "src-1");
        let deleted = db
            .with_connection(|connection| delete_source_row(connection, "src-1"))
            .expect("the delete should run");
        assert!(deleted, "the soft-deleted row should go");

        assert_eq!(
            count(&db, "SELECT COUNT(*) FROM sources WHERE id = ?1", "src-1"),
            0
        );
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM anchors WHERE source_id = ?1",
                "src-1"
            ),
            0,
            "the source's anchors cascade"
        );
        assert_eq!(
            count(&db, "SELECT COUNT(*) FROM sources WHERE id = ?1", "src-2"),
            1,
            "the live source survives"
        );
        assert_eq!(
            count(
                &db,
                "SELECT COUNT(*) FROM anchors WHERE source_id = ?1",
                "src-2"
            ),
            1,
            "the live source's anchors survive"
        );

        let again = db
            .with_connection(|connection| delete_source_row(connection, "src-1"))
            .expect("the second delete should run");
        assert!(!again, "an already deleted row reports no row went");
    }
}
