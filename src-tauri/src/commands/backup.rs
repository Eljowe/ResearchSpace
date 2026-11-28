//! Backup and restore commands (TASKS M6-03).
//!
//! Thin adapters over `src-tauri/src/backup.rs`: they resolve the app data
//! directory, call the module, and map `BackupError` to `CommandError`.
//!
//! The payloads and results are mirrored by `backupCreatePayloadSchema`,
//! `backupRestorePayloadSchema`, `backupInfoSchema`, `backupListResultSchema`
//! and `restoreResultSchema` in `src/services/contracts.ts`. The two
//! chosen-folder commands reuse those shapes: `backup_list_in` returns the same
//! entry list, and `backup_restore_from` returns the same restore result.

use serde_json::json;
use tauri::Manager;

use crate::backup::{self, BackupError, BackupInfo, RestoreResult};
use crate::db::Db;
use crate::error::CommandError;
use crate::logging;

/// Writes a backup folder into `destination` on this machine.
#[tauri::command]
pub async fn backup_create(
    app: tauri::AppHandle,
    destination: String,
) -> Result<BackupInfo, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let data_dir = data_dir(&app)?;
        match backup::create_backup(
            app.state::<Db>().inner(),
            &data_dir,
            std::path::Path::new(destination.trim()),
        )
        .map_err(CommandError::from)
        {
            Ok(info) => {
                logging::info(
                    "backup",
                    &format!(
                        "backup created: {} source(s), {} bytes",
                        info.sources, info.bytes
                    ),
                );
                Ok(info)
            }
            Err(error) => {
                // The code only: the message may name the chosen folder.
                logging::error("backup", error.code.as_str(), "backup create failed");
                Err(error)
            }
        }
    })
    .await
    .map_err(|error| CommandError::internal(format!("The backup task failed: {error}")))?
}

/// Restores the backup folder at `path` over the live library.
///
/// The previous database and `sources/` tree are kept in a `pre-restore-*`
/// folder; its path is part of the result so Settings can show it.
#[tauri::command]
pub async fn backup_restore(
    app: tauri::AppHandle,
    path: String,
) -> Result<RestoreResult, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let data_dir = data_dir(&app)?;
        match backup::restore_backup(
            app.state::<Db>().inner(),
            &data_dir,
            std::path::Path::new(path.trim()),
        )
        .map_err(CommandError::from)
        {
            Ok(result) => {
                logging::info(
                    "backup",
                    &format!(
                        "restore completed: {} source(s), schema {}",
                        result.sources, result.schema_version
                    ),
                );
                Ok(result)
            }
            Err(error) => {
                logging::error("backup", error.code.as_str(), "backup restore failed");
                Err(error)
            }
        }
    })
    .await
    .map_err(|error| CommandError::internal(format!("The restore task failed: {error}")))?
}

/// Lists `researchspace-backup-*` folders inside the app data directory,
/// newest first.
#[tauri::command]
pub async fn backup_list(app: tauri::AppHandle) -> Result<Vec<BackupInfo>, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let data_dir = data_dir(&app)?;
        backup::list_backups(&data_dir).map_err(CommandError::from)
    })
    .await
    .map_err(|error| CommandError::internal(format!("The backup list task failed: {error}")))?
}

/// Lists the backup folders inside a folder the user chose, newest first.
///
/// The folder must be absolute, exist, and be a directory; at most 200 entries
/// are returned. The same validation as `backup_create`'s destination.
#[tauri::command]
pub async fn backup_list_in(folder: String) -> Result<Vec<BackupInfo>, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        backup::list_backups_in(std::path::Path::new(folder.trim())).map_err(CommandError::from)
    })
    .await
    .map_err(|error| CommandError::internal(format!("The backup list task failed: {error}")))?
}

/// Restores the backup folder `name` directly inside `folder`, a location the
/// user chose.
///
/// `name` is one segment: separators, `..`, and an absolute path are refused,
/// and the resolved folder must stay directly inside `folder`. The archive
/// itself passes the same validation as [`backup_restore`], and the swap is
/// that same implementation.
#[tauri::command]
pub async fn backup_restore_from(
    app: tauri::AppHandle,
    folder: String,
    name: String,
) -> Result<RestoreResult, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let data_dir = data_dir(&app)?;
        match backup::restore_backup_from(
            app.state::<Db>().inner(),
            &data_dir,
            std::path::Path::new(folder.trim()),
            &name,
        )
        .map_err(CommandError::from)
        {
            Ok(result) => {
                logging::info(
                    "backup",
                    &format!(
                        "restore completed: {} source(s), schema {}",
                        result.sources, result.schema_version
                    ),
                );
                Ok(result)
            }
            Err(error) => {
                logging::error("backup", error.code.as_str(), "backup restore failed");
                Err(error)
            }
        }
    })
    .await
    .map_err(|error| CommandError::internal(format!("The restore task failed: {error}")))?
}

fn data_dir(app: &tauri::AppHandle) -> Result<std::path::PathBuf, CommandError> {
    app.path().app_data_dir().map_err(|error| {
        CommandError::internal(format!("Cannot resolve the app data directory: {error}"))
    })
}

impl From<BackupError> for CommandError {
    fn from(error: BackupError) -> Self {
        match error {
            // The user can fix these: choose another folder, or pick a backup
            // this build understands.
            BackupError::Invalid(message)
            | BackupError::Corrupt(message)
            | BackupError::SchemaTooNew(message) => CommandError::validation(message),
            BackupError::NotFound(message) => CommandError::not_found(message),
            // I/O and database failures reach the user as a generic message;
            // the operating-system text stays in developer details.
            BackupError::Io(source) => CommandError::internal(
                "The backup could not be written or read. Check the folder and disk space.",
            )
            .with_details(json!({ "reason": source.to_string() })),
            BackupError::Db(source) => {
                CommandError::internal("The library database could not be prepared for the backup.")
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
    fn maps_backup_failures_to_the_documented_command_codes() {
        let invalid = CommandError::from(BackupError::Invalid("relative".to_string()));
        assert_eq!(invalid.code, ErrorCode::Validation);

        let corrupt = CommandError::from(BackupError::Corrupt("no database".to_string()));
        assert_eq!(corrupt.code, ErrorCode::Validation);

        let newer = CommandError::from(BackupError::SchemaTooNew("v99".to_string()));
        assert_eq!(newer.code, ErrorCode::Validation);

        let missing = CommandError::from(BackupError::NotFound("absent".to_string()));
        assert_eq!(missing.code, ErrorCode::NotFound);

        let io = CommandError::from(BackupError::Io(std::io::Error::other("denied")));
        assert_eq!(io.code, ErrorCode::Internal);
        assert!(
            io.details.is_some(),
            "the operating-system reason is kept as details"
        );

        let database = CommandError::from(BackupError::Db(crate::db::DbError::Lock));
        assert_eq!(database.code, ErrorCode::Internal);
    }
}
