//! Application metadata command.

use serde::Serialize;
use tauri::Manager;

use crate::error::{AppError, CommandError};

/// Summary of the running application.
///
/// Serialises as `{ version, platform, dataDir }` and is mirrored by
/// `appInfoSchema` in `src/services/contracts.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub version: String,
    pub platform: String,
    pub data_dir: String,
}

#[tauri::command]
pub fn app_info(app: tauri::AppHandle) -> Result<AppInfo, CommandError> {
    read_app_info(&app).map_err(CommandError::from)
}

fn read_app_info(app: &tauri::AppHandle) -> Result<AppInfo, AppError> {
    let data_dir = app.path().app_data_dir().map_err(|error| {
        AppError::Internal(format!("Cannot resolve the app data directory: {error}"))
    })?;

    Ok(AppInfo {
        version: env!("CARGO_PKG_VERSION").to_string(),
        platform: std::env::consts::OS.to_string(),
        data_dir: data_dir.to_string_lossy().into_owned(),
    })
}
