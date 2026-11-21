//! Tauri entry point for researchSpace.
//!
//! The shell owns the window, filesystem, SQLite, and keychain. Business logic
//! lives in the modules under `commands`, `db`, `store`, `jobs`, and `ingest`;
//! commands are thin adapters that validate input and map errors.

pub mod commands;
pub mod db;
pub mod error;
pub mod ingest;
pub mod metadata;
pub mod secrets;
pub mod store;

#[cfg(test)]
pub(crate) mod testing;

use tauri::Manager;

/// Builds and runs the desktop shell. Returns never on success.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        // The database is opened and migrated once, before any command can run.
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?;
            let database = db::Db::open(data_dir.join(db::DB_FILE_NAME))?;
            app.manage(database);
            Ok(())
        })
        // Additional plugins (keychain, updater, ...) are registered here.
        .invoke_handler(tauri::generate_handler![
            commands::app::app_info,
            commands::collections::collection_items_add,
            commands::collections::collection_items_list,
            commands::collections::collection_items_remove,
            commands::collections::collections_create,
            commands::collections::collections_delete,
            commands::collections::collections_list,
            commands::collections::collections_move,
            commands::collections::collections_rename,
            commands::import::import_pdf,
            commands::import_queue::import_url,
            commands::merge::duplicate_status,
            commands::merge::link_source_file,
            commands::merge::merge_duplicate,
            commands::metadata::lookup_metadata,
            commands::note_refs::backlinks_for_source,
            commands::note_refs::note_refs_get,
            commands::note_refs::note_refs_list,
            commands::note_refs::note_refs_sync,
            commands::note_refs::passage_ref_save,
            commands::notes::notes_create,
            commands::notes::notes_delete,
            commands::notes::notes_get,
            commands::notes::notes_list,
            commands::notes::notes_update,
            commands::search::search_all,
            commands::secrets::llm_key_set,
            commands::secrets::llm_key_status,
            commands::secrets::llm_key_delete,
            commands::secrets::llm_settings_get,
            commands::secrets::llm_settings_set,
            commands::sources::source_reading_status_set,
            commands::sources::sources_list,
            commands::sources::update_source_metadata,
            commands::store::store_write,
            commands::store::store_read,
            commands::store::store_delete,
            commands::tags::source_tags_set,
        ]);

    if let Err(error) = builder.run(tauri::generate_context!()) {
        eprintln!("researchSpace failed to start: {error}");
        std::process::exit(1);
    }
}
