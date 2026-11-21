//! Store commands: validated byte reads and atomic writes under
//! `<app_data_dir>/sources/<id>/`.
//!
//! The payloads are mirrored by `storeWritePayloadSchema`, `storeWriteResultSchema`,
//! `storeReadResultSchema` and `storeDeleteResultSchema` in
//! `src/services/contracts.ts`.

use serde::Serialize;
use tauri::Manager;

use crate::error::CommandError;
use crate::store::{Store, StoreError};

/// Canonical file name for the bytes a store command carries.
///
/// M0-03 has no file-name argument: one blob per source at
/// `sources/<id>/original.pdf`, the path `source_files.rel_path` records.
const ORIGINAL_FILE: &str = "original.pdf";

/// Where the bytes were written, relative to the app data directory.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredFile {
    pub path: String,
}

#[tauri::command]
pub fn store_write(
    app: tauri::AppHandle,
    id: String,
    bytes: Vec<u8>,
) -> Result<StoredFile, CommandError> {
    let store = open_store(&app)?;
    let path = store.write(&id, ORIGINAL_FILE, &bytes)?;
    Ok(StoredFile { path })
}

#[tauri::command]
pub fn store_read(app: tauri::AppHandle, id: String) -> Result<Vec<u8>, CommandError> {
    let store = open_store(&app)?;
    Ok(store.read(&id, ORIGINAL_FILE)?)
}

#[tauri::command]
pub fn store_delete(app: tauri::AppHandle, id: String) -> Result<(), CommandError> {
    let store = open_store(&app)?;
    store.delete_source(&id)?;
    Ok(())
}

fn open_store(app: &tauri::AppHandle) -> Result<Store, CommandError> {
    let data_dir = app.path().app_data_dir().map_err(|error| {
        CommandError::internal(format!("Cannot resolve the app data directory: {error}"))
    })?;
    Ok(Store::open(data_dir)?)
}

impl From<StoreError> for CommandError {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Invalid(message) => CommandError::validation(message),
            StoreError::NotFound(path) => {
                CommandError::not_found(format!("No stored file at {path}"))
            }
            StoreError::Io(source) => CommandError::io(source.to_string()),
        }
    }
}
