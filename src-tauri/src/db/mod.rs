//! SQLite ownership and schema versioning.
//!
//! The database is opened once at startup (see `lib.rs`), migrated, and managed
//! as Tauri state; commands borrow it through `with_connection`. Connection
//! pragmas live in `connection`, embedded migrations in `migrate`.

pub mod anchors;
pub mod annotations;
pub mod backlinks;
pub mod board;
pub mod briefs;
pub mod connection;
pub mod maintenance;
pub mod merge;
pub mod migrate;
pub mod note_refs;
pub mod notes;
pub mod projects;
pub mod search;
pub mod settings;
pub mod sources;
pub mod sources_list;
pub mod tags;

use std::path::{Path, PathBuf};
use std::sync::{Mutex, RwLock, RwLockWriteGuard};

use rusqlite::Connection;
use thiserror::Error;

pub use migrate::{Migration, MigrationReport, MIGRATIONS};

/// File name of the SQLite database inside the app data directory.
pub const DB_FILE_NAME: &str = "researchspace.db";

/// Failures below the command layer. Commands map these to `CommandError`.
#[derive(Debug, Error)]
pub enum DbError {
    #[error("the database file could not be accessed: {0}")]
    Io(#[from] std::io::Error),
    #[error("SQLite reported an error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("migration failed: {0}")]
    Migration(String),
    #[error("{0}")]
    FutureSchema(String),
    #[error("{0}")]
    Config(String),
    #[error("the database connection is unavailable after an earlier panic")]
    Lock,
}

/// The single owned connection to `<app_data_dir>/researchspace.db`.
///
/// One mutex-guarded connection is enough for a single-user desktop app and
/// keeps WAL writers serialised without a pool. Long work belongs in jobs, not
/// in a held lock.
///
/// The connection is optional so a restore can close it, swap the database file
/// (Windows refuses to rename a file SQLite still holds open), and reopen the
/// restored file. Every other command keeps using [`Db::with_connection`].
pub struct Db {
    connection: Mutex<Option<Connection>>,
    /// Held for reading by every [`Db::with_connection`] and for writing across
    /// a restore swap, so no command observes a library whose files are being
    /// moved between [`Db::restore_guard`] and its reopen.
    restore: RwLock<()>,
    path: PathBuf,
}

impl Db {
    /// Opens (or creates) the database and applies every known migration.
    pub fn open(path: impl Into<PathBuf>) -> Result<Self, DbError> {
        Self::open_with_migrations(path, MIGRATIONS)
    }

    /// Opens the database and applies `migrations`; tests use this to inject a
    /// broken or extra migration.
    pub fn open_with_migrations(
        path: impl Into<PathBuf>,
        migrations: &[Migration],
    ) -> Result<Self, DbError> {
        let path = path.into();
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }

        let mut connection = connection::open(&path)?;
        migrate::apply(&mut connection, &path, migrations)?;

        Ok(Self {
            connection: Mutex::new(Some(connection)),
            restore: RwLock::new(()),
            path,
        })
    }

    /// Location of the database file.
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Runs `query` against the connection. The guard is released on return.
    ///
    /// Returns [`DbError::Lock`] while a restore holds the database closed.
    pub fn with_connection<T>(
        &self,
        query: impl FnOnce(&Connection) -> Result<T, DbError>,
    ) -> Result<T, DbError> {
        // Read side of the restore gate: a restore holds the write side from
        // closing the connection until the swapped files are open again.
        let _gate = self.restore.read().map_err(|_| DbError::Lock)?;
        let guard = self.connection.lock().map_err(|_| DbError::Lock)?;
        let Some(connection) = guard.as_ref() else {
            return Err(DbError::Lock);
        };
        query(connection)
    }

    /// Locks the database for a restore swap.
    ///
    /// The returned guard holds the write gate, excluding every
    /// [`Db::with_connection`] reader, until it is dropped. The caller can
    /// [`DbRestore::close`], move files, and [`DbRestore::reopen`] without
    /// re-acquiring the gate (a recursive write lock would deadlock).
    pub fn restore_guard(&self) -> Result<DbRestore<'_>, DbError> {
        let gate = self.restore.write().map_err(|_| DbError::Lock)?;
        Ok(DbRestore {
            db: self,
            _gate: gate,
        })
    }

    /// Closes the connection, releasing its file handles.
    ///
    /// Runs under a restore guard, which cannot rename an open database on
    /// Windows. Other commands fail with [`DbError::Lock`] until
    /// [`DbRestore::reopen`] runs.
    fn close_connection(&self) -> Result<(), DbError> {
        let mut guard = self.connection.lock().map_err(|_| DbError::Lock)?;
        // Dropping the connection checkpoints and closes the file.
        guard.take();
        Ok(())
    }

    /// Reopens the database file at [`Db::path`] and migrates it.
    ///
    /// A restored backup may be older than this build, so the normal forward
    /// migrations run here; a backup from a newer build is refused.
    fn reopen_connection(&self) -> Result<MigrationReport, DbError> {
        let mut guard = self.connection.lock().map_err(|_| DbError::Lock)?;
        if guard.is_some() {
            return Err(DbError::Config(
                "the database is already open; close it before reopening".to_string(),
            ));
        }

        if let Some(parent) = self.path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let mut connection = connection::open(&self.path)?;
        let report = migrate::apply(&mut connection, &self.path, MIGRATIONS)?;
        *guard = Some(connection);
        Ok(report)
    }

    /// Writes a consistent snapshot of the database to `target`.
    ///
    /// `VACUUM INTO` runs inside the connection lock and copies a
    /// transaction-consistent image through SQLite itself, including committed
    /// pages still in the WAL. A checkpoint followed by a file copy does not
    /// have that guarantee: a writer can commit between the two.
    ///
    /// Returns the snapshot's `PRAGMA user_version`; `target` must not exist.
    pub fn backup_to(&self, target: &Path) -> Result<i64, DbError> {
        self.with_connection(|connection| {
            let version: i64 = connection.query_row("PRAGMA user_version", [], |row| row.get(0))?;
            connection.execute("VACUUM INTO ?1", [target.to_string_lossy().as_ref()])?;
            Ok(version)
        })
    }

    /// Highest applied migration, read from `PRAGMA user_version`.
    pub fn schema_version(&self) -> Result<i64, DbError> {
        self.with_connection(|connection| {
            let version: i64 = connection.query_row("PRAGMA user_version", [], |row| row.get(0))?;
            Ok(version)
        })
    }
}

/// Exclusive access to a closed database during a restore swap.
///
/// Holds the write side of [`Db`]'s restore gate, so every command using
/// [`Db::with_connection`] waits or receives [`DbError::Lock`] until this guard
/// is dropped. The close/swap/reopen sequence runs without re-taking the gate.
pub struct DbRestore<'a> {
    db: &'a Db,
    _gate: RwLockWriteGuard<'a, ()>,
}

impl DbRestore<'_> {
    /// Closes the connection and releases its file handles.
    pub fn close(&self) -> Result<(), DbError> {
        self.db.close_connection()
    }

    /// Reopens the swapped-in database and applies forward migrations.
    pub fn reopen(&self) -> Result<MigrationReport, DbError> {
        self.db.reopen_connection()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;
    use rusqlite::params;

    /// Every table named in `docs/DATA-MODEL.md` sections 2 and 3.
    const DOCUMENTED_TABLES: &[&str] = &[
        "schema_migrations",
        "sources",
        "source_files",
        "sections",
        "anchors",
        "annotations",
        "briefs",
        "notes",
        "note_refs",
        "board_nodes",
        "board_edges",
        "board_view",
        "jobs",
        "settings",
        "projects",
        "project_sources",
        "source_fts",
        "note_fts",
    ];

    const DOCUMENTED_TRIGGERS: &[&str] = &[
        "trg_sources_fts_insert",
        "trg_sources_fts_update",
        "trg_sources_fts_delete",
        "trg_notes_fts_insert",
        "trg_notes_fts_update",
        "trg_notes_fts_delete",
    ];

    fn names_of(db: &Db, kind: &str) -> Vec<String> {
        db.with_connection(|connection| {
            let mut statement = connection
                .prepare("SELECT name FROM sqlite_master WHERE type = ?1 ORDER BY name")?;
            let names = statement
                .query_map([kind], |row| row.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            Ok(names)
        })
        .expect("sqlite_master should be readable")
    }

    #[test]
    fn fresh_database_has_every_documented_table_and_trigger() {
        let temp = TempDir::new("db-tables");
        let db = Db::open(temp.join(DB_FILE_NAME)).expect("the database should open");

        let tables = names_of(&db, "table");
        for expected in DOCUMENTED_TABLES {
            assert!(
                tables.iter().any(|name| name == expected),
                "missing table {expected}; found {tables:?}"
            );
        }

        let triggers = names_of(&db, "trigger");
        for expected in DOCUMENTED_TRIGGERS {
            assert!(
                triggers.iter().any(|name| name == expected),
                "missing trigger {expected}; found {triggers:?}"
            );
        }
    }

    #[test]
    fn records_every_migration_and_sets_user_version() {
        let temp = TempDir::new("db-version");
        let db = Db::open(temp.join(DB_FILE_NAME)).expect("the database should open");

        let rows = db
            .with_connection(|connection| {
                let mut statement = connection
                    .prepare("SELECT version, name FROM schema_migrations ORDER BY version")?;
                let rows = statement
                    .query_map([], |row| {
                        Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
                    })?
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(rows)
            })
            .expect("schema_migrations should be readable");

        assert_eq!(
            rows,
            vec![
                (1, "init".to_string()),
                (2, "projects".to_string()),
                (3, "board".to_string()),
                (4, "drop_collections".to_string()),
                (5, "last_read".to_string()),
                (6, "anchor_quote_500".to_string()),
                (7, "sources_content_hash".to_string()),
                (8, "brief_provider".to_string())
            ]
        );
        assert_eq!(
            db.schema_version()
                .expect("user_version should be readable"),
            8
        );
    }

    #[test]
    fn second_open_applies_nothing() {
        let temp = TempDir::new("db-reopen");
        let path = temp.join(DB_FILE_NAME);

        let first = Db::open(&path).expect("the first open should migrate");
        let applied_at = first
            .with_connection(|connection| {
                let value: String = connection.query_row(
                    "SELECT applied_at FROM schema_migrations WHERE version = 1",
                    [],
                    |row| row.get(0),
                )?;
                Ok(value)
            })
            .expect("the applied row should be readable");
        drop(first);

        let second = Db::open(&path).expect("the second open should be a no-op");
        let (count, applied_at_after) = second
            .with_connection(|connection| {
                let count: i64 =
                    connection.query_row("SELECT COUNT(*) FROM schema_migrations", [], |row| {
                        row.get(0)
                    })?;
                let applied_at: String = connection.query_row(
                    "SELECT applied_at FROM schema_migrations WHERE version = 1",
                    [],
                    |row| row.get(0),
                )?;
                Ok((count, applied_at))
            })
            .expect("schema_migrations should be readable");

        assert_eq!(count, 8);
        assert_eq!(applied_at, applied_at_after);
        assert_eq!(second.schema_version().expect("user_version"), 8);
    }

    #[test]
    fn foreign_keys_are_enforced() {
        let temp = TempDir::new("db-foreign-keys");
        let db = Db::open(temp.join(DB_FILE_NAME)).expect("the database should open");

        let enabled: i64 = db
            .with_connection(|connection| {
                let enabled: i64 =
                    connection.query_row("PRAGMA foreign_keys", [], |row| row.get(0))?;
                Ok(enabled)
            })
            .expect("foreign_keys should be readable");
        assert_eq!(enabled, 1);

        let rejected = db.with_connection(|connection| {
            connection
                .execute(
                    "INSERT INTO source_files (id, source_id, rel_path, sha256, bytes)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![
                        "file-1",
                        "missing-source",
                        "sources/x/original.pdf",
                        "abc",
                        10
                    ],
                )
                .map(|_| ())
                .map_err(DbError::from)
        });
        assert!(
            matches!(rejected, Err(DbError::Sqlite(_))),
            "a dangling source_id must violate the foreign key"
        );
    }

    #[test]
    fn drops_the_collections_tables_and_keeps_library_rows() {
        let temp = TempDir::new("db-drop-collections");
        let path = temp.join(DB_FILE_NAME);

        {
            let v3 = Db::open_with_migrations(&path, &MIGRATIONS[..3])
                .expect("the version 3 database should open");
            assert_eq!(v3.schema_version().expect("user_version"), 3);
            v3.with_connection(|connection| {
                connection.execute(
                    "INSERT INTO sources (id, csl_json, cite_key, title)
                     VALUES ('src-1', '{\"id\":\"src-1\"}', 'doe2024', 'A paper')",
                    [],
                )?;
                connection.execute(
                    "INSERT INTO briefs
                         (id, source_id, content_hash, prompt_version, model, file_path)
                     VALUES
                         ('brief-1', 'src-1', 'hash', 'brief@1', 'mock', 'sources/src-1/brief.json')",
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
                    "INSERT INTO collection_items (collection_id, source_id)
                     VALUES ('col-1', 'src-1')",
                    [],
                )?;
                Ok(())
            })
            .expect("the version 3 rows should insert");
        }

        let upgraded = Db::open(&path).expect("the database should upgrade to version 8");
        assert_eq!(upgraded.schema_version().expect("user_version"), 8);

        let (tables, sources, briefs, notes) = upgraded
            .with_connection(|connection| {
                let tables: i64 = connection.query_row(
                    "SELECT COUNT(*) FROM sqlite_master
                      WHERE type = 'table' AND name IN ('collections', 'collection_items')",
                    [],
                    |row| row.get(0),
                )?;
                let sources: i64 =
                    connection.query_row("SELECT COUNT(*) FROM sources", [], |row| row.get(0))?;
                let briefs: i64 =
                    connection.query_row("SELECT COUNT(*) FROM briefs", [], |row| row.get(0))?;
                let notes: i64 =
                    connection.query_row("SELECT COUNT(*) FROM notes", [], |row| row.get(0))?;
                Ok((tables, sources, briefs, notes))
            })
            .expect("the upgraded database should be readable");

        assert_eq!(tables, 0, "both collection tables are dropped");
        assert_eq!(sources, 1, "the paper survives the migration");
        assert_eq!(briefs, 1, "the brief survives the migration");
        assert_eq!(notes, 1, "the note survives the migration");
    }

    #[test]
    fn fts5_round_trips_sources_and_notes_through_their_triggers() {
        let temp = TempDir::new("db-fts");
        let db = Db::open(temp.join(DB_FILE_NAME)).expect("the database should open");

        db.with_connection(|connection| {
            connection.execute(
                "INSERT INTO sources (id, csl_json, cite_key, title, authors_text, abstract)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![
                    "src-1",
                    r#"{"id":"src-1"}"#,
                    "doe2024",
                    "Quantum entanglement in lattices",
                    "Doe, Jane",
                    "A study of decoherence."
                ],
            )?;
            connection.execute(
                "UPDATE source_fts SET body = ?1 WHERE source_id = ?2",
                params!["lattice gauge theory", "src-1"],
            )?;

            let by_title: String = connection.query_row(
                "SELECT source_id FROM source_fts WHERE source_fts MATCH 'entanglement'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(by_title, "src-1");

            let by_body: String = connection.query_row(
                "SELECT source_id FROM source_fts WHERE source_fts MATCH 'gauge'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(by_body, "src-1");

            connection.execute(
                "INSERT INTO notes (id, title, body_md) VALUES (?1, ?2, ?3)",
                params!["note-1", "Reading log", "anchor resolution notes"],
            )?;
            let note_hit: String = connection.query_row(
                "SELECT note_id FROM note_fts WHERE note_fts MATCH 'resolution'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(note_hit, "note-1");

            connection.execute("DELETE FROM sources WHERE id = ?1", params!["src-1"])?;
            let remaining: i64 = connection.query_row(
                "SELECT COUNT(*) FROM source_fts WHERE source_fts MATCH 'entanglement'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(remaining, 0, "the delete trigger should remove the FTS row");

            Ok(())
        })
        .expect("the FTS round trip should succeed");
    }
}
