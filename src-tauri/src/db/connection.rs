//! Opening and configuring a SQLite connection.
//!
//! The pragmas from `docs/DATA-MODEL.md` are applied here rather than in the
//! migration files: `journal_mode` cannot change inside a transaction, and the
//! others are per-connection settings that must be set on every open.

use std::path::Path;
use std::time::Duration;

use rusqlite::Connection;

use super::DbError;

/// How long a blocked writer waits for the WAL lock before failing.
pub const BUSY_TIMEOUT_MS: u64 = 5_000;

/// Opens `path` and applies the connection pragmas from DATA-MODEL.
pub fn open(path: &Path) -> Result<Connection, DbError> {
    let connection = Connection::open(path)?;
    configure(&connection)?;
    Ok(connection)
}

fn configure(connection: &Connection) -> Result<(), DbError> {
    // WAL is persistent in the database file, but SQLite reports the mode it
    // actually entered, which is "memory" for in-memory or read-only files.
    let journal_mode: String =
        connection.query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))?;
    if !journal_mode.eq_ignore_ascii_case("wal") {
        return Err(DbError::Config(format!(
            "the database did not enter WAL mode (journal_mode={journal_mode})"
        )));
    }

    connection.execute_batch("PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;")?;
    connection.busy_timeout(Duration::from_millis(BUSY_TIMEOUT_MS))?;

    // A foreign_keys pragma issued inside a transaction is silently ignored, so
    // verify it took effect instead of assuming.
    let foreign_keys: i64 = connection.query_row("PRAGMA foreign_keys", [], |row| row.get(0))?;
    if foreign_keys != 1 {
        return Err(DbError::Config(
            "foreign key enforcement could not be enabled".to_string(),
        ));
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;

    #[test]
    fn opens_a_file_database_in_wal_mode_with_foreign_keys() {
        let temp = TempDir::new("connection");
        let connection = open(&temp.join("researchspace.db")).expect("the database should open");

        let journal_mode: String = connection
            .query_row("PRAGMA journal_mode", [], |row| row.get(0))
            .expect("journal_mode should be readable");
        let foreign_keys: i64 = connection
            .query_row("PRAGMA foreign_keys", [], |row| row.get(0))
            .expect("foreign_keys should be readable");
        let busy_timeout: i64 = connection
            .query_row("PRAGMA busy_timeout", [], |row| row.get(0))
            .expect("busy_timeout should be readable");

        assert_eq!(journal_mode.to_ascii_lowercase(), "wal");
        assert_eq!(foreign_keys, 1);
        assert_eq!(busy_timeout, BUSY_TIMEOUT_MS as i64);
    }
}
