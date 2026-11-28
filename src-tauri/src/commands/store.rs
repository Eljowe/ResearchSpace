//! Store commands: validated byte reads and atomic writes under
//! `<app_data_dir>/sources/<id>/`.
//!
//! The payloads are mirrored by `storeWritePayloadSchema`, `storeWriteResultSchema`,
//! `storeReadResultSchema` and `storeDeleteResultSchema` in
//! `src/services/contracts.ts`.

use serde::Serialize;
use serde_json::json;
use tauri::Manager;

use crate::commands::import::MAX_PDF_BYTES;
use crate::error::CommandError;
use crate::store::{Store, StoreError, ORIGINAL_FILE};

/// Where the bytes were written, relative to the app data directory.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredFile {
    pub path: String,
}

#[tauri::command]
pub async fn store_write(
    app: tauri::AppHandle,
    id: String,
    bytes: Vec<u8>,
) -> Result<StoredFile, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let store = open_store(&app)?;
        store_write_into(&store, &id, &bytes)
    })
    .await
    .map_err(|error| CommandError::internal(format!("The store write task failed: {error}")))?
}

/// Applies the renderer store's write policy: a PDF inside the import cap, into
/// an id that has no stored file yet.
///
/// The only renderer caller is the browser import fallback, which generates a
/// fresh id per pick; an existing target therefore means a replayed or mistaken
/// call, and replacing it would leave rows describing bytes that are gone.
pub(crate) fn store_write_into(
    store: &Store,
    id: &str,
    bytes: &[u8],
) -> Result<StoredFile, CommandError> {
    check_pdf_size(u64::try_from(bytes.len()).unwrap_or(u64::MAX))?;
    let path = store.write_new(id, ORIGINAL_FILE, bytes)?;
    Ok(StoredFile { path })
}

/// Rejects a payload above the import cap before any bytes are written.
fn check_pdf_size(bytes: u64) -> Result<(), CommandError> {
    if bytes > MAX_PDF_BYTES {
        return Err(CommandError::validation(format!(
            "The PDF is larger than the {} MB import limit.",
            MAX_PDF_BYTES / (1024 * 1024)
        ))
        .with_details(json!({ "field": "bytes", "bytes": bytes, "cap": MAX_PDF_BYTES })));
    }
    Ok(())
}

#[tauri::command]
pub async fn store_read(app: tauri::AppHandle, id: String) -> Result<Vec<u8>, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let store = open_store(&app)?;
        Ok(store.read(&id, ORIGINAL_FILE)?)
    })
    .await
    .map_err(|error| CommandError::internal(format!("The store read task failed: {error}")))?
}

#[tauri::command]
pub async fn store_delete(app: tauri::AppHandle, id: String) -> Result<(), CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let store = open_store(&app)?;
        store.delete_source(&id)?;
        Ok(())
    })
    .await
    .map_err(|error| CommandError::internal(format!("The store delete task failed: {error}")))?
}

pub(crate) fn open_store(app: &tauri::AppHandle) -> Result<Store, CommandError> {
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
            StoreError::Exists(path) => {
                CommandError::validation(format!("A file already exists at {path}."))
            }
            StoreError::Io(source) => CommandError::io(source.to_string()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::ErrorCode;
    use crate::testing::TempDir;

    fn store(prefix: &str) -> (TempDir, Store) {
        let temp = TempDir::new(prefix);
        let store = Store::open(temp.path()).expect("the store should open");
        (temp, store)
    }

    #[test]
    fn refuses_to_replace_an_existing_pdf_for_the_same_id() {
        let (_temp, store) = store("store-write-fresh");
        let first = store_write_into(&store, "src-1", b"%PDF-1.7 first")
            .expect("the first write should succeed");
        assert_eq!(first.path, "sources/src-1/original.pdf");

        let error = store_write_into(&store, "src-1", b"%PDF-1.7 second")
            .expect_err("an existing target must be refused");

        assert_eq!(error.code, ErrorCode::Validation);
        assert_eq!(
            store
                .read("src-1", ORIGINAL_FILE)
                .expect("the stored file should stay readable"),
            b"%PDF-1.7 first",
            "the stored bytes must not be replaced"
        );
    }

    #[test]
    fn rejects_a_pdf_over_the_import_cap() {
        check_pdf_size(MAX_PDF_BYTES).expect("the cap itself is allowed");

        let error = check_pdf_size(MAX_PDF_BYTES + 1).expect_err("one byte over is refused");
        assert_eq!(error.code, ErrorCode::Validation);
    }
}
