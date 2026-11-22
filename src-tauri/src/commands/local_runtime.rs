//! Portable local-model runtime commands.
//!
//! Thin adapters over [`crate::local_runtime`]. The module owns the download,
//! verification, and unpacking; these handlers only resolve the LOCAL data
//! directory and hand back the current state.
//!
//! `local_service_*` control the private server itself: `start` makes one
//! available (reusing an external install when present), `status` reports the
//! resolved endpoint without starting anything, and `stop` kills the child the
//! app started. Starting is the slow path and runs on Tauri's blocking pool.
//!
//! The runtime is up to ~4 GB once models are added, so the data directory is
//! `app_local_data_dir` (LOCALAPPDATA on Windows) rather than roaming app data.
//! `app_data_dir` is only a fallback for platforms where the local directory is
//! unavailable.
//!
//! The state shapes are serialised camelCase.

use std::path::PathBuf;

use tauri::Manager;

use crate::error::CommandError;
use crate::local_runtime::models::{self, LocalModelState};
use crate::local_runtime::service::{self, ServiceError};
use crate::local_runtime::{self as runtime, RuntimeState};

pub use crate::local_runtime::service::{LocalServiceMode, LocalServiceStatus};

/// The LOCAL data directory shared by the runtime and local LLM commands.
pub(crate) fn local_data_dir(app: &tauri::AppHandle) -> Result<PathBuf, CommandError> {
    app.path()
        .app_local_data_dir()
        .or_else(|_| app.path().app_data_dir())
        .map_err(|error| {
            CommandError::internal(format!(
                "Cannot resolve the app local data directory: {error}"
            ))
        })
}

#[tauri::command]
pub fn local_runtime_state(app: tauri::AppHandle) -> Result<RuntimeState, CommandError> {
    let data_dir = local_data_dir(&app)?;
    Ok(runtime::state_at(&data_dir))
}

#[tauri::command]
pub fn local_runtime_install(app: tauri::AppHandle) -> Result<RuntimeState, CommandError> {
    let data_dir = local_data_dir(&app)?;
    Ok(runtime::install(&data_dir))
}

#[tauri::command]
pub fn local_runtime_cancel() -> Result<RuntimeState, CommandError> {
    Ok(runtime::cancel())
}

#[tauri::command]
pub fn local_model_state() -> Result<LocalModelState, CommandError> {
    Ok(models::state())
}

/// Starts a model download. Returns at once; progress arrives through
/// `local_model_state`.
#[tauri::command]
pub fn local_model_pull(
    app: tauri::AppHandle,
    model: String,
) -> Result<LocalModelState, CommandError> {
    let data_dir = local_data_dir(&app)?;
    Ok(models::pull(&data_dir, &model))
}

#[tauri::command]
pub fn local_model_cancel() -> Result<LocalModelState, CommandError> {
    Ok(models::cancel())
}

#[tauri::command]
pub async fn local_service_start(
    app: tauri::AppHandle,
) -> Result<LocalServiceStatus, CommandError> {
    let data_dir = local_data_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || service::ensure_started(&data_dir))
        .await
        .map_err(|error| {
            CommandError::internal(format!("The local model server task failed: {error}"))
        })?
        .map_err(CommandError::from)
}

#[tauri::command]
pub async fn local_service_status() -> Result<LocalServiceStatus, CommandError> {
    tauri::async_runtime::spawn_blocking(service::status)
        .await
        .map_err(|error| {
            CommandError::internal(format!("The local model server task failed: {error}"))
        })
}

/// Stops the managed server and reports the status that remains: an external
/// install still answers after the private child is gone.
#[tauri::command]
pub async fn local_service_stop() -> Result<LocalServiceStatus, CommandError> {
    tauri::async_runtime::spawn_blocking(|| {
        service::stop();
        service::status()
    })
    .await
    .map_err(|error| CommandError::internal(format!("The local model server task failed: {error}")))
}

impl From<ServiceError> for CommandError {
    fn from(error: ServiceError) -> Self {
        CommandError::internal(error.user_message())
    }
}
