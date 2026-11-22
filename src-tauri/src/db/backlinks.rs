//! Backlinks from a paper to the notes that cite it (TASKS M3-06, M3-08).
//!
//! One row per live note that has at least one `note_refs` row for the source.
//! `ref_count` counts every reference (plain citations and passages), and
//! `has_passage` says whether at least one of them carries a locator, quote or
//! resolved anchor. Notes are ordered newest-first, matching the notes list.

use rusqlite::{named_params, Connection};
use serde::Serialize;

use super::DbError;

/// One `backlinks_for_source` row; mirrors `backlinkRowSchema` in
/// `src/services/contracts.ts`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BacklinkRow {
    pub note_id: String,
    pub note_title: String,
    pub ref_count: i64,
    pub has_passage: bool,
}

/// Notes that reference `source_id`, newest first.
///
/// Soft-deleted notes are excluded; `note_refs` keeps their rows until the
/// purge job runs (`docs/DATA-MODEL.md` section 6).
pub fn backlinks_for_source(
    connection: &Connection,
    source_id: &str,
) -> Result<Vec<BacklinkRow>, DbError> {
    let mut statement = connection.prepare(
        "SELECT r.note_id,
                n.title,
                COUNT(*) AS ref_count,
                MAX(CASE
                      WHEN r.locator IS NOT NULL
                        OR r.quote IS NOT NULL
                        OR r.anchor_id IS NOT NULL
                      THEN 1 ELSE 0
                    END) AS has_passage
           FROM note_refs r
           JOIN notes n ON n.id = r.note_id
          WHERE r.source_id = :source_id
            AND n.deleted_at IS NULL
          GROUP BY r.note_id, n.title, n.updated_at
          ORDER BY n.updated_at DESC, n.id DESC",
    )?;

    let rows = statement
        .query_map(named_params! { ":source_id": source_id }, |row| {
            Ok(BacklinkRow {
                note_id: row.get(0)?,
                note_title: row.get(1)?,
                ref_count: row.get(2)?,
                has_passage: row.get::<_, i64>(3)? != 0,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::note_refs::{note_refs_sync, save_passage_ref};
    use crate::db::{Db, DB_FILE_NAME};
    use crate::testing::TempDir;
    use rusqlite::params;

    fn open(prefix: &str) -> (TempDir, Db) {
        let temp = TempDir::new(prefix);
        let db = Db::open(temp.join(DB_FILE_NAME)).expect("the database should open");
        (temp, db)
    }

    fn insert_source(db: &Db, id: &str, cite_key: &str) {
        db.with_connection(|connection| {
            connection.execute(
                "INSERT INTO sources (id, csl_json, cite_key, title)
                 VALUES (?1, ?2, ?3, ?4)",
                params![id, r#"{"id":"x"}"#, cite_key, "A paper"],
            )?;
            Ok(())
        })
        .expect("the source row should insert");
    }

    fn insert_note(db: &Db, id: &str, title: &str, updated_at: &str) {
        db.with_connection(|connection| {
            connection.execute(
                "INSERT INTO notes (id, title, body_md, updated_at) VALUES (?1, ?2, '', ?3)",
                params![id, title, updated_at],
            )?;
            Ok(())
        })
        .expect("the note row should insert");
    }

    fn backlinks(db: &Db, source_id: &str) -> Vec<BacklinkRow> {
        db.with_connection(|connection| backlinks_for_source(connection, source_id))
            .expect("the backlinks should be readable")
    }

    #[test]
    fn counts_refs_and_reports_passages_per_note() {
        let (_temp, db) = open("backlinks-count");
        insert_source(&db, "src-1", "okafor2024sparse");
        insert_source(&db, "src-2", "vaswani2017attention");
        insert_note(&db, "note-1", "Older note", "2026-11-18T10:00:00.000Z");
        insert_note(&db, "note-2", "Newer note", "2026-11-20T10:00:00.000Z");

        db.with_connection(|connection| {
            note_refs_sync(
                connection,
                "note-1",
                "[@okafor2024sparse] and [@vaswani2017attention]",
                &[],
            )
            .map_err(|error| DbError::Config(error.to_string()))?;
            note_refs_sync(connection, "note-2", "[@okafor2024sparse, p. 4]", &[])
                .map_err(|error| DbError::Config(error.to_string()))?;
            Ok(())
        })
        .expect("the refs should sync");

        let rows = backlinks(&db, "src-1");
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].note_id, "note-2", "newest note first");
        assert_eq!(rows[0].ref_count, 1);
        assert!(rows[0].has_passage);
        assert_eq!(rows[1].note_id, "note-1");
        assert_eq!(rows[1].ref_count, 1);
        assert!(!rows[1].has_passage);

        assert!(backlinks(&db, "missing").is_empty());
    }

    #[test]
    fn only_live_notes_are_listed() {
        let (_temp, db) = open("backlinks-soft-delete");
        insert_source(&db, "src-1", "okafor2024sparse");
        insert_note(&db, "note-1", "Doomed note", "2026-11-20T10:00:00.000Z");

        db.with_connection(|connection| {
            note_refs_sync(connection, "note-1", "[@okafor2024sparse]", &[])
                .map_err(|error| DbError::Config(error.to_string()))?;
            connection.execute(
                "UPDATE notes SET deleted_at = '2026-11-21T10:00:00.000Z' WHERE id = 'note-1'",
                [],
            )?;
            Ok(())
        })
        .expect("the refs should sync and soft-delete");

        assert!(backlinks(&db, "src-1").is_empty());
    }

    #[test]
    fn a_saved_passage_counts_and_sets_has_passage() {
        let (_temp, db) = open("backlinks-passage");
        insert_source(&db, "src-1", "okafor2024sparse");
        insert_note(&db, "note-1", "A note", "2026-11-20T10:00:00.000Z");

        db.with_connection(|connection| {
            save_passage_ref(
                connection,
                "note-1",
                "src-1",
                "Routing is stable.",
                Some("p. 4"),
                None,
                None,
                None,
            )
            .map_err(|error| DbError::Config(error.to_string()))?;
            Ok(())
        })
        .expect("the passage should save");

        let rows = backlinks(&db, "src-1");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].ref_count, 1);
        assert!(rows[0].has_passage);
    }
}
