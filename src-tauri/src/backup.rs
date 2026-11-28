//! Library backup and restore (TASKS M6-03).
//!
//! ## Format
//!
//! A backup is a **plain directory**, not an archive: no zip crate is allowed in
//! this build, and a directory is inspectable and restorable by hand. The
//! command creates
//!
//! ```text
//! researchspace-backup-<YYYYMMDD-HHMMSS>/
//!   researchspace.db        consistent snapshot of the SQLite database (`VACUUM INTO`)
//!   sources/                the whole store tree, one subdirectory per source
//!   backup.json             manifest: format, createdAt, schemaVersion, appVersion
//! ```
//!
//! Restore takes that **folder**; the Settings > Storage panel names the folder
//! it wrote so the user can move or copy it. It is unencrypted, like the data
//! directory (`docs/ARCHITECTURE.md` section 12).
//!
//! Backups written to a folder the user chose are outside the app data
//! directory, so `list_backups_in` reads that folder and `restore_backup_from`
//! restores one named entry from it through the same validated swap as
//! [`restore_backup`].
//!
//! ## Safety
//!
//! - Create builds into `<destination>/.tmp-<id>` and renames it into place, so a
//!   failure leaves no half-written `researchspace-backup-*` folder.
//! - Restore validates the folder (database present and readable, `sources/`
//!   present, schema version known to this build) **before it touches live data**.
//!   It then copies the archive into a staging directory and runs `quick_check`
//!   on the staged database, closes the database connection, moves the live
//!   database and `sources/` into `pre-restore-<timestamp>/`, moves the staged
//!   files in, and reopens (migrating an older schema forward).
//! - A failure during the swap, or a reopened database that cannot be opened or
//!   migrated, rolls the live files back out of the pre-restore folder and
//!   reopens the previous database, so the app is never left without a library.
//!   The pre-restore folder is kept.

use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OpenFlags};
use serde::Serialize;
use thiserror::Error;

use crate::db::{Db, DbError, DbRestore, DB_FILE_NAME, MIGRATIONS};

/// Prefix of a backup folder, matching the Settings panel and this module.
pub const BACKUP_PREFIX: &str = "researchspace-backup-";
/// Prefix of the copy taken right before a restore overwrites live data.
pub const PRE_RESTORE_PREFIX: &str = "pre-restore-";
/// Manifest file inside a backup folder.
pub const MANIFEST_FILE: &str = "backup.json";
/// Version of the folder layout, written into the manifest.
pub const BACKUP_FORMAT: u32 = 1;
/// Directory of source files inside a backup, same name as the live one.
const SOURCES_DIR: &str = "sources";
/// Most entries [`list_backups_in`] returns, so a folder of thousands cannot
/// stall the Settings panel.
pub const MAX_LISTED_BACKUPS: usize = 200;

/// Failures below the command layer; mapped to `CommandError` in
/// `src-tauri/src/commands/backup.rs`.
#[derive(Debug, Error)]
pub enum BackupError {
    #[error("{0}")]
    Invalid(String),
    #[error("{0}")]
    NotFound(String),
    #[error("{0}")]
    Corrupt(String),
    #[error("{0}")]
    SchemaTooNew(String),
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(transparent)]
    Db(#[from] DbError),
}

/// One backup folder, as seen by the renderer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupInfo {
    /// Absolute path of the backup directory.
    pub path: String,
    /// ISO-8601 UTC creation time, from the manifest or the folder name.
    pub created_at: String,
    /// Total size of the folder's files.
    pub bytes: u64,
    /// Number of source directories inside `sources/`.
    pub sources: u64,
}

/// What a restore did.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreResult {
    pub restored_from: String,
    /// Where the previous live data was kept.
    pub pre_restore_path: String,
    /// Schema version of the restored database after any upgrade.
    pub schema_version: i64,
    pub sources: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    format: u32,
    created_at: String,
    schema_version: i64,
    app_version: &'static str,
    sources: u64,
}

/// Writes a backup of `data_dir` into `destination`.
///
/// `db` must be the connection for `data_dir/researchspace.db`; the snapshot is
/// taken with `VACUUM INTO` under the connection lock so it includes every
/// committed page, including those still in the WAL.
pub fn create_backup(
    db: &Db,
    data_dir: &Path,
    destination: &Path,
) -> Result<BackupInfo, BackupError> {
    if !destination.is_absolute() {
        return Err(BackupError::Invalid(
            "Choose an absolute folder for the backup.".to_string(),
        ));
    }
    if destination.exists() && !destination.is_dir() {
        return Err(BackupError::Invalid(
            "The backup destination is a file, not a folder.".to_string(),
        ));
    }
    fs::create_dir_all(destination)?;

    let db_source = data_dir.join(DB_FILE_NAME);
    if !db_source.is_file() {
        return Err(BackupError::NotFound(format!(
            "No database exists at {}.",
            db_source.display()
        )));
    }

    let timestamp = now_seconds();
    let stage = destination.join(format!(".tmp-{}", uuid::Uuid::now_v7()));
    let built = build_backup(db, &stage, data_dir, timestamp);

    let (sources, bytes) = match built {
        Ok(totals) => totals,
        Err(error) => {
            let _ = fs::remove_dir_all(&stage);
            return Err(error);
        }
    };

    let final_dir = unique_child(
        destination,
        &format!("{BACKUP_PREFIX}{}", compact(timestamp)),
    );
    if let Err(error) = fs::rename(&stage, &final_dir) {
        let _ = fs::remove_dir_all(&stage);
        return Err(BackupError::Io(error));
    }

    Ok(BackupInfo {
        path: final_dir.to_string_lossy().into_owned(),
        created_at: iso_timestamp(timestamp),
        bytes,
        sources,
    })
}

/// Fills `stage` with a database snapshot, the sources tree, and the manifest.
/// Returns `(sources, bytes)` for the final folder.
fn build_backup(
    db: &Db,
    stage: &Path,
    data_dir: &Path,
    timestamp: u64,
) -> Result<(u64, u64), BackupError> {
    fs::create_dir_all(stage)?;

    // `VACUUM INTO` is a consistent snapshot taken through the connection; the
    // stage is fresh, so the target cannot exist.
    let schema_version = db.backup_to(&stage.join(DB_FILE_NAME))?;

    let sources_source = data_dir.join(SOURCES_DIR);
    let sources_target = stage.join(SOURCES_DIR);
    if sources_source.is_dir() {
        copy_tree(&sources_source, &sources_target)?;
    } else {
        fs::create_dir_all(&sources_target)?;
    }

    let sources = count_directories(&sources_target)?;
    let manifest = Manifest {
        format: BACKUP_FORMAT,
        created_at: iso_timestamp(timestamp),
        schema_version,
        app_version: env!("CARGO_PKG_VERSION"),
        sources,
    };
    let manifest_json = serde_json::to_vec_pretty(&manifest)
        .map_err(|error| BackupError::Corrupt(format!("manifest could not be written: {error}")))?;
    fs::write(stage.join(MANIFEST_FILE), manifest_json)?;

    Ok((sources, directory_bytes(stage)?))
}

/// Restores the backup folder at `backup_dir` over `data_dir`.
///
/// Validation happens before the live database is closed, so a bad archive
/// leaves existing data untouched.
pub fn restore_backup(
    db: &Db,
    data_dir: &Path,
    backup_dir: &Path,
) -> Result<RestoreResult, BackupError> {
    let archive = validate_archive(backup_dir)?;
    let sources = count_directories(&backup_dir.join(SOURCES_DIR))?;

    // Copy the archive to a staging directory next to the live data first, so a
    // failed copy cannot have touched anything.
    let stage = data_dir.join(format!(".tmp-restore-{}", uuid::Uuid::now_v7()));
    if let Err(error) = fill_stage(backup_dir, &stage) {
        let _ = fs::remove_dir_all(&stage);
        return Err(error);
    }
    // `user_version` proves only that the header is readable. Check the staged
    // b-trees before live data is moved aside, so a damaged database is refused
    // while the previous library is still in place.
    if let Err(error) = verify_database(&stage.join(DB_FILE_NAME)) {
        let _ = fs::remove_dir_all(&stage);
        return Err(error);
    }

    let safety = unique_child(
        data_dir,
        &format!("{PRE_RESTORE_PREFIX}{}", compact(now_seconds())),
    );
    if let Err(error) = fs::create_dir_all(&safety) {
        let _ = fs::remove_dir_all(&stage);
        return Err(BackupError::Io(error));
    }

    // One write gate spans the close, the file swap, and the reopen, so no
    // command can read a half-swapped library.
    let restore = db.restore_guard()?;
    if let Err(error) = swap_in(&restore, data_dir, &stage, &safety) {
        let _ = fs::remove_dir_all(&stage);
        return Err(error);
    }
    let _ = fs::remove_dir_all(&stage);

    let report = match restore.reopen() {
        Ok(report) => report,
        // The swapped-in database was accepted by `quick_check` but cannot be
        // opened or migrated. The previous library is untouched in `safety`;
        // putting it back is the only state that keeps the app usable.
        Err(error) => {
            return Err(roll_back_after_failed_reopen(
                &restore, data_dir, &safety, error,
            ))
        }
    };

    Ok(RestoreResult {
        restored_from: backup_dir.to_string_lossy().into_owned(),
        pre_restore_path: safety.to_string_lossy().into_owned(),
        schema_version: report.to_version.max(archive.schema_version),
        sources,
    })
}

/// Restores the backup folder `name` directly inside `folder`.
///
/// `folder` is the location the user chose, which need not be the app data
/// directory. The name must be one plain segment and the resolved folder must
/// sit directly inside `folder`, so `..`, separators, an absolute path, or a
/// link pointing elsewhere are refused before any database work. The archive
/// then passes the same validation as [`restore_backup`], which performs the
/// swap: there is one restore path, not two.
pub fn restore_backup_from(
    db: &Db,
    data_dir: &Path,
    folder: &Path,
    name: &str,
) -> Result<RestoreResult, BackupError> {
    let archive = backup_in(folder, name)?;
    restore_backup(db, data_dir, &archive)
}

/// Resolves one backup folder inside a user-chosen folder.
fn backup_in(folder: &Path, name: &str) -> Result<PathBuf, BackupError> {
    validate_backup_folder(folder)?;

    let name = name.trim();
    crate::store::validate_segment(name, "backup folder name").map_err(|error| {
        BackupError::Invalid(format!("That backup name is not valid: {error}."))
    })?;

    let candidate = folder.join(name);
    if !candidate.exists() {
        return Err(BackupError::NotFound(format!(
            "No backup named {name} exists in {}.",
            folder.display()
        )));
    }

    // Canonical paths catch a link that leaves the chosen folder even though
    // the name itself carries no separator.
    let canonical_folder = folder.canonicalize()?;
    let canonical_candidate = candidate.canonicalize()?;
    if canonical_candidate.parent() != Some(canonical_folder.as_path()) {
        return Err(BackupError::Invalid(
            "A backup must be directly inside the chosen folder.".to_string(),
        ));
    }
    if !canonical_candidate.is_dir() {
        return Err(BackupError::Invalid(
            "A backup is a folder, not a file.".to_string(),
        ));
    }

    Ok(candidate)
}

/// Checks a folder the user chose: absolute, existing, a directory, readable.
fn validate_backup_folder(folder: &Path) -> Result<(), BackupError> {
    if !folder.is_absolute() {
        return Err(BackupError::Invalid(
            "Choose an absolute folder that holds backups.".to_string(),
        ));
    }
    if !folder.exists() {
        return Err(BackupError::NotFound(format!(
            "No folder exists at {}.",
            folder.display()
        )));
    }
    if !folder.is_dir() {
        return Err(BackupError::Invalid(
            "The backup location is a file, not a folder.".to_string(),
        ));
    }
    fs::read_dir(folder)?;
    Ok(())
}

struct Archive {
    schema_version: i64,
}

/// Checks that `backup_dir` holds a database and a sources tree this build can
/// read. Nothing is written here.
fn validate_archive(backup_dir: &Path) -> Result<Archive, BackupError> {
    if !backup_dir.exists() {
        return Err(BackupError::NotFound(format!(
            "No backup folder exists at {}.",
            backup_dir.display()
        )));
    }
    if !backup_dir.is_dir() {
        return Err(BackupError::Invalid(
            "A backup is a folder, not a file.".to_string(),
        ));
    }

    let db_file = backup_dir.join(DB_FILE_NAME);
    if !db_file.is_file() {
        return Err(BackupError::Corrupt(format!(
            "The backup has no {DB_FILE_NAME} file."
        )));
    }
    if !backup_dir.join(SOURCES_DIR).is_dir() {
        return Err(BackupError::Corrupt(
            "The backup has no sources/ folder.".to_string(),
        ));
    }

    let schema_version = read_schema_version(&db_file)?;
    let newest_known = MIGRATIONS
        .last()
        .map(|migration| migration.version)
        .unwrap_or(0);
    if schema_version > newest_known {
        return Err(BackupError::SchemaTooNew(format!(
            "The backup is at schema version {schema_version}, newer than this build's {newest_known}."
        )));
    }

    Ok(Archive { schema_version })
}

/// Reads `PRAGMA user_version` from a database file without writing it.
fn read_schema_version(db_file: &Path) -> Result<i64, BackupError> {
    let connection = Connection::open_with_flags(db_file, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|error| {
            BackupError::Corrupt(format!("The backup database cannot be opened: {error}"))
        })?;
    let version: i64 = connection
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|error| {
            BackupError::Corrupt(format!("The backup database is unreadable: {error}"))
        })?;
    Ok(version)
}

/// Runs `PRAGMA quick_check` on a database file and refuses a damaged one.
///
/// A readable header and `user_version` are not proof that the b-trees are
/// sound; detecting damage after the swap would leave the live library gone.
fn verify_database(db_file: &Path) -> Result<(), BackupError> {
    let connection = Connection::open_with_flags(db_file, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|error| {
            BackupError::Corrupt(format!("The backup database cannot be opened: {error}"))
        })?;
    let result: String = connection
        .query_row("PRAGMA quick_check", [], |row| row.get(0))
        .map_err(|error| {
            BackupError::Corrupt(format!(
                "The backup database failed its consistency check: {error}"
            ))
        })?;
    if result != "ok" {
        return Err(BackupError::Corrupt(format!(
            "The backup database failed its consistency check: {result}"
        )));
    }
    Ok(())
}

fn fill_stage(backup_dir: &Path, stage: &Path) -> Result<(), BackupError> {
    fs::create_dir_all(stage)?;
    fs::copy(backup_dir.join(DB_FILE_NAME), stage.join(DB_FILE_NAME))?;
    copy_tree(&backup_dir.join(SOURCES_DIR), &stage.join(SOURCES_DIR))?;
    Ok(())
}

/// Closes the database, moves live files into `safety`, and installs `stage`.
///
/// On any failure the moved files are restored and the database reopened, so an
/// interrupted restore leaves the previous library in place.
fn swap_in(
    db: &DbRestore<'_>,
    data_dir: &Path,
    stage: &Path,
    safety: &Path,
) -> Result<(), BackupError> {
    // Only the database, its WAL sidecars, and the sources tree are live state.
    let live_names = [
        DB_FILE_NAME.to_string(),
        format!("{DB_FILE_NAME}-wal"),
        format!("{DB_FILE_NAME}-shm"),
        SOURCES_DIR.to_string(),
    ];

    db.close()?;

    let mut moved: Vec<String> = Vec::new();
    for name in &live_names {
        let from = data_dir.join(name);
        if !from.exists() {
            continue;
        }
        if let Err(error) = fs::rename(&from, safety.join(name)) {
            roll_back(data_dir, safety, &moved);
            let _ = db.reopen();
            return Err(BackupError::Io(error));
        }
        moved.push(name.clone());
    }

    for name in [DB_FILE_NAME.to_string(), SOURCES_DIR.to_string()] {
        let from = stage.join(&name);
        if let Err(error) = fs::rename(&from, data_dir.join(&name)) {
            roll_back(data_dir, safety, &moved);
            let _ = db.reopen();
            return Err(BackupError::Io(error));
        }
    }

    Ok(())
}

/// Moves the previous live files back out of the safety folder.
fn roll_back(data_dir: &Path, safety: &Path, moved: &[String]) {
    for name in moved.iter().rev() {
        let _ = fs::rename(safety.join(name), data_dir.join(name));
    }
}

/// Puts the pre-restore copy back after the restored database failed to open.
///
/// The swapped-in files are the only thing in `data_dir`, so they are removed
/// first; the previous database and `sources/` tree then move back out of
/// `safety` and the previous database is reopened.
fn roll_back_after_failed_reopen(
    db: &DbRestore<'_>,
    data_dir: &Path,
    safety: &Path,
    error: DbError,
) -> BackupError {
    let put_back = || -> Result<(), BackupError> {
        for name in [
            DB_FILE_NAME.to_string(),
            format!("{DB_FILE_NAME}-wal"),
            format!("{DB_FILE_NAME}-shm"),
            SOURCES_DIR.to_string(),
        ] {
            let path = data_dir.join(&name);
            if path.is_dir() {
                fs::remove_dir_all(&path)?;
            } else if path.exists() {
                fs::remove_file(&path)?;
            }
        }
        for entry in fs::read_dir(safety)? {
            let entry = entry?;
            fs::rename(entry.path(), data_dir.join(entry.file_name()))?;
        }
        db.reopen()?;
        Ok(())
    };

    match put_back() {
        Ok(()) => BackupError::Corrupt(format!(
            "The restored database could not be opened ({error}); the previous library was put back."
        )),
        Err(rollback) => BackupError::Corrupt(format!(
            "The restored database could not be opened ({error}), and the previous library could not be put back ({rollback}). Its files remain in {}.",
            safety.display()
        )),
    }
}

/// Lists backup folders in `data_dir`, newest first.
///
/// Only folders named `researchspace-backup-*` count; the pre-restore copies and
/// staging folders are not backups the user asked for. An absent data directory
/// lists nothing, which keeps a fresh profile quiet.
pub fn list_backups(data_dir: &Path) -> Result<Vec<BackupInfo>, BackupError> {
    if !data_dir.exists() {
        return Ok(Vec::new());
    }

    collect_backups(data_dir)
}

/// Lists the backup folders in a folder the user chose, newest first.
///
/// Unlike [`list_backups`], an absent folder is an error because the user typed
/// or picked it. At most [`MAX_LISTED_BACKUPS`] entries are returned.
pub fn list_backups_in(folder: &Path) -> Result<Vec<BackupInfo>, BackupError> {
    validate_backup_folder(folder)?;

    let mut backups = collect_backups(folder)?;
    backups.truncate(MAX_LISTED_BACKUPS);
    Ok(backups)
}

/// Reads the `researchspace-backup-*` directories directly inside `folder`.
fn collect_backups(folder: &Path) -> Result<Vec<BackupInfo>, BackupError> {
    let mut backups: Vec<BackupInfo> = Vec::new();
    for entry in fs::read_dir(folder)? {
        let entry = entry?;
        if !entry.file_type()?.is_dir() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(folder_timestamp) = name.strip_prefix(BACKUP_PREFIX) else {
            continue;
        };

        let path = entry.path();
        let sources = count_directories(&path.join(SOURCES_DIR)).unwrap_or(0);
        backups.push(BackupInfo {
            created_at: manifest_timestamp(&path).unwrap_or_else(|| folder_iso(folder_timestamp)),
            bytes: directory_bytes(&path).unwrap_or(0),
            sources,
            path: path.to_string_lossy().into_owned(),
        });
    }

    backups.sort_by(|left, right| right.created_at.cmp(&left.created_at));
    Ok(backups)
}

fn manifest_timestamp(path: &Path) -> Option<String> {
    let bytes = fs::read(path.join(MANIFEST_FILE)).ok()?;
    let value: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    value
        .get("createdAt")
        .and_then(|created| created.as_str())
        .map(str::to_string)
}

/// Copies a directory tree. Regular files and directories only: a backup never
/// follows a link, so it cannot pull in data from outside `sources/`.
fn copy_tree(from: &Path, to: &Path) -> Result<(), std::io::Error> {
    fs::create_dir_all(to)?;
    for entry in fs::read_dir(from)? {
        let entry = entry?;
        let target = to.join(entry.file_name());
        let file_type = entry.file_type()?;
        if file_type.is_dir() {
            copy_tree(&entry.path(), &target)?;
        } else if file_type.is_file() {
            fs::copy(entry.path(), &target)?;
        }
    }
    Ok(())
}

fn count_directories(path: &Path) -> Result<u64, std::io::Error> {
    if !path.is_dir() {
        return Ok(0);
    }
    let mut count = 0;
    for entry in fs::read_dir(path)? {
        if entry?.file_type()?.is_dir() {
            count += 1;
        }
    }
    Ok(count)
}

fn directory_bytes(path: &Path) -> Result<u64, std::io::Error> {
    let mut total = 0;
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        let file_type = entry.file_type()?;
        if file_type.is_dir() {
            total += directory_bytes(&entry.path())?;
        } else if file_type.is_file() {
            total += entry.metadata()?.len();
        }
    }
    Ok(total)
}

/// First free child of `parent` named `base`, or `base-2`, `base-3`, ...
fn unique_child(parent: &Path, base: &str) -> PathBuf {
    let first = parent.join(base);
    if !first.exists() {
        return first;
    }
    for suffix in 2u32.. {
        let candidate = parent.join(format!("{base}-{suffix}"));
        if !candidate.exists() {
            return candidate;
        }
    }
    unreachable!("the suffix range is effectively unbounded")
}

fn now_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .unwrap_or(0)
}

/// `1970-01-01T00:00:00Z` style, from epoch seconds.
fn iso_timestamp(seconds: u64) -> String {
    let days = (seconds / 86_400) as i64;
    let of_day = seconds % 86_400;
    let (year, month, day) = civil_from_days(days);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        of_day / 3_600,
        (of_day % 3_600) / 60,
        of_day % 60
    )
}

/// `YYYYMMDD-HHMMSS`, filesystem-safe and sortable.
fn compact(seconds: u64) -> String {
    let iso = iso_timestamp(seconds);
    let digits: String = iso
        .chars()
        .filter(|character| character.is_ascii_digit())
        .collect();
    match digits.get(0..14) {
        Some(value) => format!("{}-{}", &value[0..8], &value[8..14]),
        None => format!("{seconds}"),
    }
}

/// Turns `researchspace-backup-<YYYYMMDD-HHMMSS>` back into an ISO timestamp for
/// folders whose manifest is missing.
fn folder_iso(folder_timestamp: &str) -> String {
    let digits: String = folder_timestamp
        .chars()
        .filter(|character| character.is_ascii_digit())
        .collect();
    if digits.len() < 14 {
        return folder_timestamp.to_string();
    }
    format!(
        "{}-{}-{}T{}:{}:{}Z",
        &digits[0..4],
        &digits[4..6],
        &digits[6..8],
        &digits[8..10],
        &digits[10..12],
        &digits[12..14]
    )
}

/// Days since 1970-01-01 to a civil date (Howard Hinnant's algorithm).
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let year = if month <= 2 { year + 1 } else { year };
    (year, month, day)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::sources::{insert_imported_source, ImportedSource};
    use crate::testing::TempDir;

    const SOURCE_ID: &str = "src-1";

    struct Env {
        data: TempDir,
        db: Db,
    }

    impl Env {
        fn new(prefix: &str) -> Self {
            let data = TempDir::new(prefix);
            let db = Db::open(data.join(DB_FILE_NAME)).expect("the database should open");
            Self { data, db }
        }

        fn seed(&self, title: &str, pdf: &[u8]) {
            self.db
                .with_connection(|connection| {
                    insert_imported_source(
                        connection,
                        &ImportedSource {
                            id: SOURCE_ID,
                            file_id: "file-1",
                            title,
                            csl_json: r#"{"id":"src-1","type":"document","title":"A paper"}"#,
                            cite_key: "import-src1",
                            content_hash: "abc123",
                            rel_path: "sources/src-1/original.pdf",
                            bytes: pdf.len() as i64,
                        },
                    )
                })
                .expect("seeding should work");

            let directory = self.data.path().join("sources").join(SOURCE_ID);
            fs::create_dir_all(&directory).expect("the source directory should exist");
            fs::write(directory.join("original.pdf"), pdf).expect("the source file should exist");
        }

        fn title(&self) -> String {
            self.db
                .with_connection(|connection| {
                    Ok(connection.query_row(
                        "SELECT title FROM sources WHERE id = ?1",
                        [SOURCE_ID],
                        |row| row.get::<_, String>(0),
                    )?)
                })
                .expect("the title should be readable")
        }

        /// Changes the live row and file after a backup, keeping the ids unique.
        fn mutate(&self, title: &str, pdf: &[u8]) {
            self.db
                .with_connection(|connection| {
                    connection.execute(
                        "UPDATE sources SET title = ?1 WHERE id = ?2",
                        rusqlite::params![title, SOURCE_ID],
                    )?;
                    Ok(())
                })
                .expect("the live title should change");
            fs::write(
                self.data
                    .path()
                    .join("sources")
                    .join(SOURCE_ID)
                    .join("original.pdf"),
                pdf,
            )
            .expect("the live file should change");
        }

        fn pdf(&self) -> Vec<u8> {
            fs::read(
                self.data
                    .path()
                    .join("sources")
                    .join(SOURCE_ID)
                    .join("original.pdf"),
            )
            .expect("the stored PDF should be readable")
        }
    }

    fn path_of(info: &BackupInfo) -> PathBuf {
        PathBuf::from(&info.path)
    }

    /// Overwrites the header of the page that roots `table`, damaging a b-tree
    /// while leaving page 1 and `user_version` readable.
    fn corrupt_btree_page(path: &Path, table: &str) {
        let (root, page_size) = {
            let connection = Connection::open(path).expect("open the snapshot for reading");
            let root: i64 = connection
                .query_row(
                    "SELECT rootpage FROM sqlite_master WHERE type = 'table' AND name = ?1",
                    [table],
                    |row| row.get(0),
                )
                .expect("the table root page should be known");
            let page_size: i64 = connection
                .query_row("PRAGMA page_size", [], |row| row.get(0))
                .expect("the page size should be readable");
            (root, page_size)
        };

        use std::io::{Seek, SeekFrom, Write};
        let mut file = fs::OpenOptions::new()
            .write(true)
            .open(path)
            .expect("the snapshot should be writable");
        file.seek(SeekFrom::Start(((root - 1) * page_size) as u64))
            .expect("seek to the table root");
        file.write_all(&[0xFF; 64]).expect("damage the page header");
    }

    #[test]
    fn round_trips_the_database_and_a_source_file() {
        let env = Env::new("backup-round-trip");
        env.seed("Original title", b"%PDF-1.7 original bytes");
        let destination = TempDir::new("backup-destination");

        let info = create_backup(&env.db, env.data.path(), destination.path())
            .expect("the backup should be created");
        let archive = path_of(&info);

        assert!(
            archive
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with(BACKUP_PREFIX),
            "unexpected folder {archive:?}"
        );
        assert!(archive.join(DB_FILE_NAME).is_file());
        assert!(archive
            .join(SOURCES_DIR)
            .join(SOURCE_ID)
            .join("original.pdf")
            .is_file());
        assert!(archive.join(MANIFEST_FILE).is_file());
        assert_eq!(info.sources, 1);
        assert!(info.bytes > 0, "the size should be reported");
        // The snapshot is a standalone database: it opens without the live WAL.
        let archived_db =
            Connection::open(archive.join(DB_FILE_NAME)).expect("the archived database opens");
        let integrity: String = archived_db
            .query_row("PRAGMA integrity_check", [], |row| row.get(0))
            .expect("integrity_check should run");
        assert_eq!(integrity, "ok");
        // The copy went through staging and was renamed into place.
        assert!(
            fs::read_dir(destination.path())
                .expect("the destination should be readable")
                .all(|entry| !entry
                    .expect("an entry should be readable")
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".tmp-")),
            "no staging folder should remain"
        );

        // Change the live library after the backup.
        env.mutate("Changed title", b"%PDF-1.7 changed bytes");
        assert_eq!(env.title(), "Changed title");

        let result =
            restore_backup(&env.db, env.data.path(), &archive).expect("the restore should succeed");

        assert_eq!(env.title(), "Original title");
        assert_eq!(env.pdf(), b"%PDF-1.7 original bytes");
        assert_eq!(result.sources, 1);
        assert_eq!(result.schema_version, 8);
        assert_eq!(
            env.db
                .schema_version()
                .expect("the restored database is open"),
            8
        );
        let safety = PathBuf::from(&result.pre_restore_path);
        assert!(safety.is_dir(), "the pre-restore folder must be kept");
        assert!(
            safety.join(DB_FILE_NAME).is_file(),
            "the previous database is kept for recovery"
        );
    }

    #[test]
    fn a_backup_copies_sources_and_ignores_the_staging_directory() {
        let env = Env::new("backup-ignores-tmp");
        env.seed("Original title", b"%PDF-1.7 original bytes");

        // A crashed import's staged download sits beside `sources/`.
        let staged = env
            .data
            .path()
            .join(crate::store::TEMP_DIR)
            .join("download.pdf");
        fs::create_dir_all(staged.parent().expect("the staging file has a parent"))
            .expect("tmp/ should exist");
        fs::write(&staged, b"%PDF-1.7 staged bytes").expect("the staged file should exist");

        let destination = TempDir::new("backup-ignores-tmp-destination");
        let info = create_backup(&env.db, env.data.path(), destination.path())
            .expect("the backup should be created");
        let archive = path_of(&info);

        assert_eq!(info.sources, 1, "only real sources count");
        assert!(
            !archive.join(crate::store::TEMP_DIR).exists(),
            "staging files are not part of a backup"
        );
        assert!(staged.is_file(), "the backup leaves the staging file alone");
    }

    #[test]
    fn rejects_a_corrupt_archive_without_touching_live_data() {
        let env = Env::new("backup-corrupt");
        env.seed("Original title", b"%PDF-1.7 original bytes");

        let broken = TempDir::new("backup-broken");
        let empty_folder = TempDir::new("backup-empty-folder");
        let corrupt = empty_folder.join("researchspace.db");
        fs::write(&corrupt, b"this is not a database").expect("the fake db should be writable");

        for archive in [
            broken.path().to_path_buf(),
            empty_folder.path().to_path_buf(),
        ] {
            let error = restore_backup(&env.db, env.data.path(), &archive)
                .expect_err("a corrupt archive must be refused");
            assert!(
                matches!(error, BackupError::NotFound(_) | BackupError::Corrupt(_)),
                "unexpected error: {error}"
            );
        }

        assert_eq!(env.title(), "Original title");
        assert_eq!(env.pdf(), b"%PDF-1.7 original bytes");
        assert!(
            !env.data
                .path()
                .join(format!("{PRE_RESTORE_PREFIX}00000000-000000"))
                .exists(),
            "a refused restore writes no safety copy"
        );
    }

    #[test]
    fn refuses_a_backup_from_a_newer_build() {
        let env = Env::new("backup-newer");
        env.seed("Original title", b"%PDF-1.7 original bytes");

        let destination = TempDir::new("backup-newer-destination");
        let info = create_backup(&env.db, env.data.path(), destination.path())
            .expect("the backup should be created");
        let archive = path_of(&info);

        // Pretend a newer build wrote the archive.
        let connection = Connection::open(archive.join(DB_FILE_NAME)).expect("open for rewriting");
        connection
            .pragma_update(None, "user_version", 99)
            .expect("user_version should be writable");
        drop(connection);

        let error = restore_backup(&env.db, env.data.path(), &archive)
            .expect_err("a newer schema must be refused");
        assert!(matches!(error, BackupError::SchemaTooNew(_)));
        assert_eq!(env.title(), "Original title");
    }

    #[test]
    fn refuses_a_snapshot_that_fails_quick_check_before_touching_live_data() {
        let env = Env::new("backup-quick-check");
        env.seed("Original title", b"%PDF-1.7 original bytes");

        let destination = TempDir::new("backup-quick-check-destination");
        let info = create_backup(&env.db, env.data.path(), destination.path())
            .expect("the backup should be created");
        let archive = path_of(&info);

        corrupt_btree_page(&archive.join(DB_FILE_NAME), "sources");

        let error = restore_backup(&env.db, env.data.path(), &archive)
            .expect_err("a snapshot that fails quick_check must be refused");
        match &error {
            BackupError::Corrupt(message) => assert!(
                message.contains("consistency check"),
                "the refusal should name the failed check: {message}"
            ),
            other => panic!("unexpected error: {other}"),
        }

        assert_eq!(env.title(), "Original title");
        assert_eq!(env.pdf(), b"%PDF-1.7 original bytes");
        assert!(
            fs::read_dir(env.data.path())
                .expect("the data directory should be readable")
                .all(|entry| !entry
                    .expect("an entry should be readable")
                    .file_name()
                    .to_string_lossy()
                    .starts_with(PRE_RESTORE_PREFIX)),
            "a snapshot refused before the swap writes no safety copy"
        );
    }

    #[test]
    fn puts_the_previous_library_back_when_the_restored_database_cannot_open() {
        let env = Env::new("backup-reopen-failure");
        env.seed("Original title", b"%PDF-1.7 original bytes");

        let destination = TempDir::new("backup-reopen-failure-destination");
        let info = create_backup(&env.db, env.data.path(), destination.path())
            .expect("the backup should be created");
        let archive = path_of(&info);

        // Valid enough for `user_version` and `quick_check`, but migration 6
        // reads `anchors`, which this snapshot no longer has.
        {
            let connection = Connection::open(archive.join(DB_FILE_NAME))
                .expect("open the snapshot for rewriting");
            connection
                .execute_batch(
                    "DROP TABLE anchors;
                     DELETE FROM schema_migrations WHERE version >= 6;
                     PRAGMA user_version = 5;",
                )
                .expect("the snapshot should be damaged behind a known version");
        }

        let error = restore_backup(&env.db, env.data.path(), &archive)
            .expect_err("a failed reopen must fail the restore");
        match &error {
            BackupError::Corrupt(message) => assert!(
                message.contains("previous library was put back"),
                "the refusal should say the previous library was restored: {message}"
            ),
            other => panic!("unexpected error: {other}"),
        }

        // The previous library, not the half-restored snapshot, is what is open.
        assert_eq!(env.title(), "Original title");
        assert_eq!(env.pdf(), b"%PDF-1.7 original bytes");
        assert_eq!(
            env.db
                .schema_version()
                .expect("the previous database should be open"),
            8
        );
    }

    #[test]
    fn lists_only_backup_folders_newest_first() {
        let env = Env::new("backup-list");
        env.seed("Original title", b"%PDF-1.7 original bytes");

        create_backup(&env.db, env.data.path(), env.data.path()).expect("first backup");
        // A same-second second backup gets a numeric suffix and still lists.
        create_backup(&env.db, env.data.path(), env.data.path()).expect("second backup");
        fs::create_dir_all(env.data.path().join("pre-restore-20200101-000000"))
            .expect("the safety folder should exist");

        let backups = list_backups(env.data.path()).expect("listing should work");
        assert_eq!(backups.len(), 2);
        for backup in &backups {
            assert!(backup.path.contains(BACKUP_PREFIX));
            assert!(backup.bytes > 0);
            assert_eq!(backup.sources, 1);
            assert!(backup.created_at.ends_with('Z'));
        }
        assert!(list_backups(&env.data.path().join("absent"))
            .expect("an absent dir lists empty")
            .is_empty());
    }

    fn name_of(info: &BackupInfo) -> String {
        path_of(info)
            .file_name()
            .expect("a backup folder has a name")
            .to_string_lossy()
            .into_owned()
    }

    #[test]
    fn lists_backups_in_a_chosen_folder_and_caps_the_list() {
        let env = Env::new("backup-list-in");
        env.seed("Original title", b"%PDF-1.7 original bytes");
        let chosen = TempDir::new("backup-chosen");

        let info = create_backup(&env.db, env.data.path(), chosen.path())
            .expect("the backup should be created");
        // Decoys: a safety copy and a stray file are not backups.
        fs::create_dir_all(chosen.path().join("pre-restore-20200101-000000"))
            .expect("the decoy folder should exist");
        fs::write(chosen.path().join("notes.txt"), b"not a backup")
            .expect("the decoy file should exist");

        let backups = list_backups_in(chosen.path()).expect("listing should work");
        assert_eq!(backups.len(), 1, "only the backup folder lists");
        assert_eq!(path_of(&backups[0]), path_of(&info));
        assert_eq!(backups[0].sources, 1);
        assert!(backups[0].bytes > 0);
        assert!(backups[0].created_at.ends_with('Z'));

        for index in 0..MAX_LISTED_BACKUPS {
            fs::create_dir_all(
                chosen
                    .path()
                    .join(format!("{BACKUP_PREFIX}20000101-0000{index:02}")),
            )
            .expect("a filler folder should exist");
        }
        let capped = list_backups_in(chosen.path()).expect("listing should work");
        assert_eq!(capped.len(), MAX_LISTED_BACKUPS, "the list is capped");
    }

    #[test]
    fn refuses_a_chosen_backup_location_that_is_not_a_folder() {
        let chosen = TempDir::new("backup-list-bad");
        let file = chosen.join("a-file");
        fs::write(&file, b"not a folder").expect("the file should exist");

        let relative =
            list_backups_in(Path::new("backups")).expect_err("a relative folder must be refused");
        assert!(matches!(relative, BackupError::Invalid(_)));

        let missing =
            list_backups_in(&chosen.join("absent")).expect_err("a missing folder must be refused");
        assert!(matches!(missing, BackupError::NotFound(_)));

        let not_a_folder = list_backups_in(&file).expect_err("a file must be refused");
        assert!(matches!(not_a_folder, BackupError::Invalid(_)));
    }

    #[test]
    fn restores_a_backup_from_a_chosen_folder_into_an_empty_data_dir() {
        let source = Env::new("backup-from-source");
        source.seed("Original title", b"%PDF-1.7 original bytes");
        let chosen = TempDir::new("backup-from-chosen");
        let info = create_backup(&source.db, source.data.path(), chosen.path())
            .expect("the backup should be created");

        // A second profile with nothing in its data directory.
        let target = Env::new("backup-from-target");
        let result = restore_backup_from(
            &target.db,
            target.data.path(),
            chosen.path(),
            &name_of(&info),
        )
        .expect("the restore should succeed");

        assert_eq!(target.title(), "Original title");
        assert_eq!(target.pdf(), b"%PDF-1.7 original bytes");
        assert_eq!(result.sources, 1);
        assert_eq!(result.restored_from, info.path);
        assert!(PathBuf::from(&result.pre_restore_path).is_dir());
    }

    #[test]
    fn refuses_a_backup_name_outside_the_chosen_folder() {
        let env = Env::new("backup-from-name");
        env.seed("Original title", b"%PDF-1.7 original bytes");
        let chosen = TempDir::new("backup-from-name-chosen");
        create_backup(&env.db, env.data.path(), chosen.path()).expect("the backup");

        for name in [
            "",
            " ",
            "..",
            "../",
            "../backup",
            "nested/backup",
            "nested\\backup",
            "C:\\backup",
            "missing",
        ] {
            let error = restore_backup_from(&env.db, env.data.path(), chosen.path(), name)
                .expect_err("an unsafe name must be refused");
            assert!(
                matches!(error, BackupError::Invalid(_) | BackupError::NotFound(_)),
                "unexpected error for {name:?}: {error}"
            );
        }

        // A real backup that lives in another folder is not reachable by name.
        let other = TempDir::new("backup-from-name-other");
        let other_info = create_backup(&env.db, env.data.path(), other.path())
            .expect("the second backup should be created");
        let elsewhere = format!("{BACKUP_PREFIX}20000101-000000");
        fs::rename(path_of(&other_info), other.path().join(&elsewhere))
            .expect("the other backup should be renamed");
        assert!(!chosen.path().join(&elsewhere).exists());
        let error = restore_backup_from(&env.db, env.data.path(), chosen.path(), &elsewhere)
            .expect_err("a backup in another folder must not resolve");
        assert!(matches!(error, BackupError::NotFound(_)));

        assert_eq!(
            env.title(),
            "Original title",
            "a refused name leaves the library alone"
        );
    }

    #[test]
    fn refuses_a_directory_a_file_and_a_corrupt_archive_in_a_chosen_folder() {
        let env = Env::new("backup-from-corrupt");
        env.seed("Original title", b"%PDF-1.7 original bytes");
        let chosen = TempDir::new("backup-from-corrupt-chosen");

        // Right name, no database or sources inside.
        let plain_name = format!("{BACKUP_PREFIX}20260101-000000");
        fs::create_dir_all(chosen.path().join(&plain_name)).expect("the plain folder");
        let error = restore_backup_from(&env.db, env.data.path(), chosen.path(), &plain_name)
            .expect_err("a folder without a database is corrupt");
        assert!(matches!(error, BackupError::Corrupt(_)));

        // A file with a backup name.
        let file_name = format!("{BACKUP_PREFIX}20260101-000001");
        fs::write(chosen.path().join(&file_name), b"not a database").expect("the fake file");
        let error = restore_backup_from(&env.db, env.data.path(), chosen.path(), &file_name)
            .expect_err("a file is not a backup folder");
        assert!(matches!(error, BackupError::Invalid(_)));

        // Well-shaped folder whose database is unreadable.
        let corrupt_name = format!("{BACKUP_PREFIX}20260101-000002");
        let corrupt = chosen.path().join(&corrupt_name);
        fs::create_dir_all(corrupt.join(SOURCES_DIR)).expect("the sources folder");
        fs::write(corrupt.join(DB_FILE_NAME), b"this is not a database").expect("the fake db");
        let error = restore_backup_from(&env.db, env.data.path(), chosen.path(), &corrupt_name)
            .expect_err("an unreadable database is corrupt");
        assert!(matches!(error, BackupError::Corrupt(_)));

        assert_eq!(env.title(), "Original title");
        assert_eq!(env.pdf(), b"%PDF-1.7 original bytes");
        assert!(
            fs::read_dir(env.data.path())
                .expect("the data directory is readable")
                .all(|entry| !entry
                    .expect("an entry is readable")
                    .file_name()
                    .to_string_lossy()
                    .starts_with(PRE_RESTORE_PREFIX)),
            "a refused restore writes no safety copy"
        );
    }

    #[test]
    fn formats_timestamps_without_a_date_dependency() {
        assert_eq!(iso_timestamp(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso_timestamp(1_700_000_000), "2023-11-14T22:13:20Z");
        assert_eq!(compact(1_700_000_000), "20231114-221320");
        assert_eq!(iso_timestamp(1_709_164_800), "2024-02-29T00:00:00Z");
        assert_eq!(
            folder_iso(&format!("{BACKUP_PREFIX}20231114-221320")),
            "2023-11-14T22:13:20Z"
        );
    }
}
