//! Embedded, forward-only schema migrations.
//!
//! Migration files live in `src-tauri/migrations/NNNN_short_name.sql` and are
//! compiled in with `include_str!`; nothing is read from disk at runtime. Each
//! pending migration runs in its own transaction and is recorded in
//! `schema_migrations`, so a failure leaves neither partial schema nor a row.
//!
//! Policy: `docs/DATA-MODEL.md` section 4. A database written by a newer build
//! is refused rather than migrated down.

use std::path::Path;

use rusqlite::{params, Connection};

use super::DbError;

/// One embedded migration. `version` is the number in the file name.
#[derive(Debug, Clone, Copy)]
pub struct Migration {
    pub version: i64,
    pub name: &'static str,
    pub sql: &'static str,
}

/// Every migration this build knows, in the order they must be applied.
pub const MIGRATIONS: &[Migration] = &[
    Migration {
        version: 1,
        name: "init",
        sql: include_str!("../../migrations/0001_init.sql"),
    },
    Migration {
        version: 2,
        name: "projects",
        sql: include_str!("../../migrations/0002_projects.sql"),
    },
    Migration {
        version: 3,
        name: "board",
        sql: include_str!("../../migrations/0003_board.sql"),
    },
    Migration {
        version: 4,
        name: "drop_collections",
        sql: include_str!("../../migrations/0004_drop_collections.sql"),
    },
    Migration {
        version: 5,
        name: "last_read",
        sql: include_str!("../../migrations/0005_last_read.sql"),
    },
    Migration {
        version: 6,
        name: "anchor_quote_500",
        sql: include_str!("../../migrations/0006_anchor_quote_500.sql"),
    },
    Migration {
        version: 7,
        name: "sources_content_hash",
        sql: include_str!("../../migrations/0007_sources_content_hash.sql"),
    },
    Migration {
        version: 8,
        name: "brief_provider",
        sql: include_str!("../../migrations/0008_brief_provider.sql"),
    },
];

/// What a migration run did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MigrationReport {
    /// Schema version before the run.
    pub from_version: i64,
    /// Schema version after the run.
    pub to_version: i64,
    /// Versions applied by this run, ascending; empty when already current.
    pub applied: Vec<i64>,
}

/// Brings the database up to the newest known migration.
///
/// The caller must have opened a writable connection (`connection::open`).
/// Pass `db_path` so an upgrade of a database that already holds data can be
/// backed up before it runs.
pub fn apply(
    connection: &mut Connection,
    db_path: &Path,
    migrations: &[Migration],
) -> Result<MigrationReport, DbError> {
    validate_order(migrations)?;

    let applied = applied_versions(connection)?;
    let from_version = applied.last().copied().unwrap_or(0);

    let known: Vec<i64> = migrations
        .iter()
        .map(|migration| migration.version)
        .collect();
    let newest_known = known.last().copied().unwrap_or(0);
    if let Some(unknown) = applied.iter().find(|version| !known.contains(version)) {
        return Err(DbError::FutureSchema(format!(
            "the database is at schema version {unknown}, which this build does not know"
        )));
    }
    if from_version > newest_known {
        return Err(DbError::FutureSchema(format!(
            "the database is at schema version {from_version}, newer than {newest_known}"
        )));
    }

    let pending: Vec<&Migration> = migrations
        .iter()
        .filter(|migration| !applied.contains(&migration.version))
        .collect();
    if pending.is_empty() {
        return Ok(MigrationReport {
            from_version,
            to_version: from_version,
            applied: Vec::new(),
        });
    }

    // A fresh database has nothing worth backing up; an upgrade does.
    if !applied.is_empty() {
        let newest_pending = pending
            .last()
            .map(|migration| migration.version)
            .unwrap_or(from_version);
        backup_before_upgrade(connection, db_path, newest_pending)?;
    }

    for migration in &pending {
        apply_one(connection, migration)?;
    }

    let to_version = pending
        .last()
        .map(|migration| migration.version)
        .unwrap_or(from_version);
    let report = MigrationReport {
        from_version,
        to_version,
        applied: pending.iter().map(|migration| migration.version).collect(),
    };
    // Versions and counts only; migration names are static and could be added
    // here if a future upgrade needs more context.
    crate::logging::info(
        "db",
        &format!(
            "applied {} migration(s), schema {} -> {}",
            report.applied.len(),
            report.from_version,
            report.to_version
        ),
    );
    Ok(report)
}

/// Applies one migration inside a single transaction and records it.
fn apply_one(connection: &mut Connection, migration: &Migration) -> Result<(), DbError> {
    let transaction = connection.transaction()?;
    transaction.execute_batch(migration.sql)?;
    transaction.execute(
        "INSERT INTO schema_migrations (version, name) VALUES (?1, ?2)",
        params![migration.version, migration.name],
    )?;
    // DATA-MODEL: `user_version` mirrors the highest applied version as a fast check.
    transaction.pragma_update(None, "user_version", migration.version)?;
    transaction.commit()?;
    Ok(())
}

/// Versions already recorded, ascending. A database with no `schema_migrations`
/// table is fresh: migration 1 creates the table itself.
fn applied_versions(connection: &Connection) -> Result<Vec<i64>, DbError> {
    if !table_exists(connection, "schema_migrations")? {
        return Ok(Vec::new());
    }

    let mut statement =
        connection.prepare("SELECT version FROM schema_migrations ORDER BY version")?;
    let versions = statement
        .query_map([], |row| row.get::<_, i64>(0))?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(versions)
}

fn table_exists(connection: &Connection, name: &str) -> Result<bool, DbError> {
    let count: i64 = connection.query_row(
        "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
        [name],
        |row| row.get(0),
    )?;
    Ok(count > 0)
}

fn validate_order(migrations: &[Migration]) -> Result<(), DbError> {
    let mut previous = 0;
    for migration in migrations {
        if migration.version <= previous {
            return Err(DbError::Migration(format!(
                "migration versions must increase: {} follows {previous}",
                migration.version
            )));
        }
        previous = migration.version;
    }
    Ok(())
}

/// Copies the database to `backups/pre-migration-NNNN.db` before an upgrade,
/// per DATA-MODEL section 4. `VACUUM INTO` writes a consistent snapshot through
/// the connection, so pages still in the WAL are included and no file copy can
/// race a writer.
fn backup_before_upgrade(
    connection: &Connection,
    db_path: &Path,
    version: i64,
) -> Result<(), DbError> {
    let Some(data_dir) = db_path.parent() else {
        return Ok(());
    };
    let backups = data_dir.join("backups");
    std::fs::create_dir_all(&backups)?;
    let target = backups.join(format!("pre-migration-{version:04}.db"));
    if target.exists() {
        std::fs::remove_file(&target)?;
    }
    connection.execute("VACUUM INTO ?1", [target.to_string_lossy().as_ref()])?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{connection, Db, DbError};
    use crate::testing::TempDir;

    const UPGRADE_MIGRATIONS: &[Migration] = &[
        MIGRATIONS[0],
        MIGRATIONS[1],
        MIGRATIONS[2],
        MIGRATIONS[3],
        MIGRATIONS[4],
        MIGRATIONS[5],
        MIGRATIONS[6],
        MIGRATIONS[7],
        Migration {
            version: 9,
            name: "add_note_pins",
            sql: "CREATE TABLE note_pins (id TEXT PRIMARY KEY);",
        },
    ];

    const BROKEN_MIGRATIONS: &[Migration] = &[
        MIGRATIONS[0],
        Migration {
            version: 2,
            name: "broken",
            sql: "CREATE TABLE half_written (id TEXT PRIMARY KEY);
                  INSERT INTO missing_table (id) VALUES ('x');",
        },
    ];

    fn manual_versions(connection: &Connection) -> Vec<i64> {
        applied_versions(connection).expect("schema_migrations should be readable")
    }

    #[test]
    fn a_failing_migration_rolls_back_completely() {
        let temp = TempDir::new("migrate-broken");
        let path = temp.join("researchspace.db");
        let mut connection = connection::open(&path).expect("the database should open");

        let error = apply(&mut connection, &path, BROKEN_MIGRATIONS)
            .expect_err("the broken migration should fail");
        assert!(
            matches!(error, DbError::Sqlite(_)),
            "unexpected error: {error}"
        );

        assert_eq!(manual_versions(&connection), vec![1]);

        let half_exists: i64 = connection
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'half_written'",
                [],
                |row| row.get(0),
            )
            .expect("sqlite_master should be readable");
        assert_eq!(half_exists, 0, "the partial table should be rolled back");

        let user_version: i64 = connection
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .expect("user_version should be readable");
        assert_eq!(user_version, 1);
    }

    #[test]
    fn refuses_a_database_migrated_by_a_newer_build() {
        let temp = TempDir::new("migrate-newer");
        let path = temp.join("researchspace.db");
        drop(Db::open_with_migrations(&path, UPGRADE_MIGRATIONS).expect("the upgrade should work"));

        let error = match Db::open(&path) {
            Ok(_) => panic!("a newer schema must be refused"),
            Err(error) => error,
        };
        match error {
            DbError::FutureSchema(message) => assert!(message.contains('9')),
            other => panic!("unexpected error: {other}"),
        }
    }

    #[test]
    fn backs_up_an_existing_database_before_upgrading_it() {
        let temp = TempDir::new("migrate-backup");
        let path = temp.join("researchspace.db");
        let fresh =
            Db::open_with_migrations(&path, MIGRATIONS).expect("the fresh database should open");
        fresh
            .with_connection(|connection| {
                connection.execute(
                    "INSERT INTO sources (id, csl_json, cite_key, title)
                     VALUES ('src-1', '{\"id\":\"src-1\"}', 'doe2024', 'A paper')",
                    [],
                )?;
                Ok(())
            })
            .expect("the source should insert");
        drop(fresh);

        let report = apply(
            &mut connection::open(&path).expect("the database should reopen"),
            &path,
            UPGRADE_MIGRATIONS,
        )
        .expect("the upgrade should work");
        assert_eq!(report.applied, vec![9]);

        let backup = temp.join("backups").join("pre-migration-0009.db");
        assert!(backup.is_file(), "an upgrade should back up the database");

        // `VACUUM INTO` writes a readable, standalone snapshot of the old schema.
        let snapshot = connection::open(&backup).expect("the pre-migration copy should open");
        let version: i64 = snapshot
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .expect("the copy's user_version should be readable");
        assert_eq!(version, 8);
        let sources: i64 = snapshot
            .query_row("SELECT COUNT(*) FROM sources", [], |row| row.get(0))
            .expect("the copy's rows should be readable");
        assert_eq!(sources, 1, "the snapshot holds the seeded row");
    }

    #[test]
    fn upgrades_a_v4_database_with_a_nullable_last_read_column() {
        let temp = TempDir::new("migrate-last-read");
        let path = temp.join("researchspace.db");

        {
            let v4 = Db::open_with_migrations(&path, &MIGRATIONS[..4])
                .expect("the version 4 database should open");
            assert_eq!(v4.schema_version().expect("user_version"), 4);
            v4.with_connection(|connection| {
                connection.execute(
                    "INSERT INTO sources (id, csl_json, cite_key, title)
                     VALUES ('src-1', '{\"id\":\"src-1\"}', 'doe2024', 'A paper')",
                    [],
                )?;
                Ok(())
            })
            .expect("the v4 row should insert");
        }

        let upgraded = Db::open(&path).expect("the v4 database should upgrade");
        assert_eq!(upgraded.schema_version().expect("user_version"), 8);

        let (declared_type, not_null) = upgraded
            .with_connection(|connection| {
                Ok(connection.query_row(
                    "SELECT type, \"notnull\" FROM pragma_table_info('sources')
                      WHERE name = 'last_read_at'",
                    [],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
                )?)
            })
            .expect("the upgraded column should be listed");
        assert_eq!(declared_type, "TEXT");
        assert_eq!(not_null, 0, "last_read_at is nullable");

        let last_read: Option<String> = upgraded
            .with_connection(|connection| {
                Ok(connection.query_row(
                    "SELECT last_read_at FROM sources WHERE id = 'src-1'",
                    [],
                    |row| row.get(0),
                )?)
            })
            .expect("the row should survive the upgrade");
        assert_eq!(last_read, None, "a v4 row has never been read");
    }

    #[test]
    fn upgrades_a_v5_database_and_keeps_anchor_references() {
        let temp = TempDir::new("migrate-anchor-quote");
        let path = temp.join("researchspace.db");

        {
            let v5 = Db::open_with_migrations(&path, &MIGRATIONS[..5])
                .expect("the version 5 database should open");
            assert_eq!(v5.schema_version().expect("user_version"), 5);
            v5.with_connection(|connection| {
                connection.execute(
                    "INSERT INTO sources (id, csl_json, cite_key, title)
                     VALUES ('src-1', '{\"id\":\"src-1\"}', 'doe2024', 'A paper')",
                    [],
                )?;
                connection.execute(
                    "INSERT INTO anchors (id, source_id, owner_kind, owner_id, quote, method)
                     VALUES ('anchor-ann', 'src-1', 'annotation', 'ann-1', 'A highlight', 'exact'),
                            ('anchor-ref', 'src-1', 'note_ref', 'ref-1', 'A passage', 'exact'),
                            ('anchor-free', 'src-1', 'brief_claim', 'brief-1:c1', 'A claim', 'exact')",
                    [],
                )?;
                connection.execute(
                    "INSERT INTO annotations (id, source_id, anchor_id, kind, page, rects_json)
                     VALUES ('ann-1', 'src-1', 'anchor-ann', 'highlight', 1, '[]')",
                    [],
                )?;
                connection.execute(
                    "INSERT INTO notes (id, title, body_md) VALUES ('note-1', 'Reading', 'Body')",
                    [],
                )?;
                connection.execute(
                    "INSERT INTO note_refs (id, note_id, source_id, anchor_id, cite_key)
                     VALUES ('ref-1', 'note-1', 'src-1', 'anchor-ref', 'doe2024')",
                    [],
                )?;
                Ok(())
            })
            .expect("the version 5 rows should insert");
        }

        let upgraded = Db::open(&path).expect("the version 5 database should upgrade");
        assert_eq!(upgraded.schema_version().expect("user_version"), 8);

        upgraded
            .with_connection(|connection| {
                let count: i64 =
                    connection.query_row("SELECT COUNT(*) FROM anchors", [], |row| row.get(0))?;
                assert_eq!(count, 3, "every anchor row survives the rebuild");

                let annotation_anchor: Option<String> = connection.query_row(
                    "SELECT anchor_id FROM annotations WHERE id = 'ann-1'",
                    [],
                    |row| row.get(0),
                )?;
                assert_eq!(
                    annotation_anchor.as_deref(),
                    Some("anchor-ann"),
                    "the annotation keeps its anchor reference"
                );
                let note_ref_anchor: Option<String> = connection.query_row(
                    "SELECT anchor_id FROM note_refs WHERE id = 'ref-1'",
                    [],
                    |row| row.get(0),
                )?;
                assert_eq!(
                    note_ref_anchor.as_deref(),
                    Some("anchor-ref"),
                    "the note ref keeps its anchor reference"
                );

                let indexes: i64 = connection.query_row(
                    "SELECT COUNT(*) FROM sqlite_master
                      WHERE type = 'index' AND name IN ('ux_anchors_owner', 'ix_anchors_source',
                                                        'ix_anchors_page', 'ix_anchors_owner_id')",
                    [],
                    |row| row.get(0),
                )?;
                assert_eq!(indexes, 4, "the rebuilt table has its indexes");

                let at_bound = "x".repeat(500);
                connection.execute(
                    "UPDATE anchors SET quote = ?1 WHERE id = 'anchor-free'",
                    rusqlite::params![at_bound],
                )?;
                let over_bound = "x".repeat(501);
                assert!(
                    connection
                        .execute(
                            "UPDATE anchors SET quote = ?1 WHERE id = 'anchor-free'",
                            rusqlite::params![over_bound],
                        )
                        .is_err(),
                    "the new CHECK rejects a quote over 500 characters"
                );
                Ok(())
            })
            .expect("the upgraded anchors should be readable");
    }

    #[test]
    fn upgrades_a_v6_database_and_adds_the_content_hash_index() {
        let temp = TempDir::new("migrate-content-hash");
        let path = temp.join("researchspace.db");

        {
            let v6 = Db::open_with_migrations(&path, &MIGRATIONS[..6])
                .expect("the version 6 database should open");
            assert_eq!(v6.schema_version().expect("user_version"), 6);
            v6.with_connection(|connection| {
                // Two rows may share a digest: the new index is not UNIQUE.
                connection.execute(
                    "INSERT INTO sources (id, csl_json, cite_key, title, content_hash)
                     VALUES ('src-1', '{\"id\":\"src-1\"}', 'doe2024', 'A paper', 'abc123'),
                            ('src-2', '{\"id\":\"src-2\"}', 'roe2025', 'Another paper', 'abc123')",
                    [],
                )?;
                Ok(())
            })
            .expect("the v6 rows should insert");
        }

        let upgraded = Db::open(&path).expect("the v6 database should upgrade");
        assert_eq!(upgraded.schema_version().expect("user_version"), 8);

        upgraded
            .with_connection(|connection| {
                let indexes: i64 = connection.query_row(
                    "SELECT COUNT(*) FROM sqlite_master
                      WHERE type = 'index' AND name = 'ix_sources_content_hash'",
                    [],
                    |row| row.get(0),
                )?;
                assert_eq!(indexes, 1, "the digest lookup has an index");

                // The duplicate-check query names the indexed column, so SQLite
                // plans it as an index probe rather than a table scan.
                let plan: String = connection.query_row(
                    "EXPLAIN QUERY PLAN
                     SELECT id FROM sources WHERE content_hash = 'abc123' ORDER BY added_at LIMIT 1",
                    [],
                    |row| row.get(3),
                )?;
                assert!(
                    plan.contains("ix_sources_content_hash"),
                    "the duplicate check does not use the index: {plan}"
                );

                let rows: i64 = connection.query_row(
                    "SELECT COUNT(*) FROM sources WHERE content_hash = 'abc123'",
                    [],
                    |row| row.get(0),
                )?;
                assert_eq!(rows, 2, "a shared digest is still allowed");
                Ok(())
            })
            .expect("the upgraded index should be readable");
    }

    #[test]
    fn upgrades_a_v7_database_and_adds_the_nullable_provider_column() {
        let temp = TempDir::new("migrate-brief-provider");
        let path = temp.join("researchspace.db");

        {
            let v7 = Db::open_with_migrations(&path, &MIGRATIONS[..7])
                .expect("the version 7 database should open");
            assert_eq!(v7.schema_version().expect("user_version"), 7);
            v7.with_connection(|connection| {
                connection.execute(
                    "INSERT INTO sources (id, csl_json, cite_key, title)
                     VALUES ('src-1', '{\"id\":\"src-1\"}', 'doe2024', 'A paper')",
                    [],
                )?;
                connection.execute(
                    "INSERT INTO briefs
                         (id, source_id, content_hash, prompt_version, model, file_path)
                     VALUES ('brief-1', 'src-1', 'hash', 'brief@1', 'mock',
                             'sources/src-1/brief.json')",
                    [],
                )?;
                Ok(())
            })
            .expect("the v7 brief should insert");
        }

        let upgraded = Db::open(&path).expect("the v7 database should upgrade");
        assert_eq!(upgraded.schema_version().expect("user_version"), 8);

        upgraded
            .with_connection(|connection| {
                let (declared_type, not_null) = connection.query_row(
                    "SELECT type, \"notnull\" FROM pragma_table_info('briefs')
                      WHERE name = 'provider'",
                    [],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
                )?;
                assert_eq!(declared_type, "TEXT");
                assert_eq!(not_null, 0, "a legacy brief has no known provider");

                let provider: Option<String> = connection.query_row(
                    "SELECT provider FROM briefs WHERE id = 'brief-1'",
                    [],
                    |row| row.get(0),
                )?;
                assert_eq!(provider, None, "the v7 row survives with a null provider");
                Ok(())
            })
            .expect("the upgraded briefs should be readable");
    }

    #[test]
    fn rejects_migrations_that_are_not_in_ascending_order() {
        let temp = TempDir::new("migrate-order");
        let path = temp.join("researchspace.db");
        let mut connection = connection::open(&path).expect("the database should open");

        let error = apply(&mut connection, &path, &[MIGRATIONS[0], MIGRATIONS[0]])
            .expect_err("duplicate versions should be refused");
        assert!(matches!(error, DbError::Migration(_)));
    }
}
