//! Tauri entry point for researchSpace.
//!
//! The shell owns the window, filesystem, SQLite, and keychain. Business logic
//! lives in the modules under `commands`, `db`, `store`, and `ingest`; the
//! `jobs` queue is planned and has no module yet. Commands are thin adapters
//! that validate input and map errors.

pub mod backup;
pub mod clock;
pub mod commands;
pub mod db;
pub mod error;
pub mod ingest;
pub mod local_llm;
pub mod local_runtime;
pub mod logging;
pub mod metadata;
pub mod secrets;
pub mod store;

#[cfg(test)]
pub(crate) mod testing;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tauri::{Listener, Manager};

/// Label of the main window from `tauri.conf.json`.
const MAIN_WINDOW: &str = "main";
/// Label of the frameless startup window from `tauri.conf.json`.
const SPLASH_WINDOW: &str = "splash";
/// Event the renderer emits once the first route has painted.
const APP_READY_EVENT: &str = "app:ready";
/// Hard cap: the main window is revealed even if `app:ready` never arrives.
const READY_CAP: Duration = Duration::from_secs(10);

/// Builds and runs the desktop shell until the app exits.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        // The database is opened and migrated once, before any command can run.
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?;
            // The redacted local log is installed before anything can fail, so
            // a startup or migration failure is recorded; a directory that
            // cannot be written leaves every log call a no-op.
            logging::init(data_dir.join(logging::LOG_DIR_NAME));
            logging::install_panic_hook();

            let database = match db::Db::open(data_dir.join(db::DB_FILE_NAME)) {
                Ok(database) => database,
                Err(error) => {
                    logging::error("app", "E_DB", "the database could not be opened");
                    return Err(error.into());
                }
            };
            let store = store::Store::open(&data_dir)?;
            // Downloads are staged under `<data_dir>/tmp`; a crash can leave one
            // behind. Clear old ones best effort: a file that cannot be removed
            // must not keep the app from starting.
            let _ = store.clean_temp(Duration::from_secs(24 * 60 * 60));
            // A merge used to leave the survivor's file under the absorbed
            // source; move those bytes back before anything can purge them.
            match commands::maintenance::repair_merged_file_paths(&database, &store) {
                Ok(report) if report.repaired > 0 || report.missing > 0 => logging::info(
                    "startup",
                    &format!(
                        "repaired {} stored file path(s), {} missing",
                        report.repaired, report.missing
                    ),
                ),
                Ok(_) => {}
                Err(_) => logging::error(
                    "startup",
                    "E_INTERNAL",
                    "stored file paths could not be repaired",
                ),
            }
            let schema_version = database.schema_version().unwrap_or(-1);
            logging::info(
                "app",
                &format!(
                    "started version={} schema={schema_version}",
                    env!("CARGO_PKG_VERSION")
                ),
            );
            app.manage(database);

            watch_startup(app.handle().clone());
            Ok(())
        })
        // Native OS file/folder dialogs, used by the import dialog's Browse button.
        .plugin(tauri_plugin_dialog::init())
        // Additional plugins (keychain, updater, ...) are registered here.
        .invoke_handler(tauri::generate_handler![
            commands::annotations::annotation_create,
            commands::annotations::annotation_delete,
            commands::annotations::annotation_reanchor,
            commands::annotations::annotation_update,
            commands::annotations::annotations_list,
            commands::app::app_info,
            commands::backup::backup_create,
            commands::backup::backup_list,
            commands::backup::backup_list_in,
            commands::backup::backup_restore,
            commands::backup::backup_restore_from,
            commands::board::board_edge_delete,
            commands::board::board_edges_upsert,
            commands::board::board_node_delete,
            commands::board::board_nodes_upsert,
            commands::board::board_state_get,
            commands::board::board_viewport_write,
            commands::briefs::brief_get,
            commands::briefs::brief_save,
            commands::briefs::brief_usage_month,
            commands::briefs::briefs_list,
            commands::diagnostics::pdf_density_check,
            commands::duplicates::source_duplicates_scan,
            commands::export::export_save,
            commands::export::sources_csl_list,
            commands::extraction::extraction_cache_read,
            commands::extraction::extraction_cache_write,
            commands::import::import_pdf,
            commands::import_queue::import_url,
            commands::local_llm::local_llm_complete,
            commands::local_llm::local_llm_status,
            commands::local_runtime::local_model_cancel,
            commands::local_runtime::local_model_pull,
            commands::local_runtime::local_model_state,
            commands::local_runtime::local_runtime_cancel,
            commands::local_runtime::local_runtime_install,
            commands::local_runtime::local_runtime_state,
            commands::local_runtime::local_service_start,
            commands::local_runtime::local_service_status,
            commands::local_runtime::local_service_stop,
            commands::maintenance::maintenance_deleted_summary,
            commands::maintenance::maintenance_purge,
            commands::merge::duplicate_status,
            commands::merge::link_source_file,
            commands::merge::merge_duplicate,
            commands::metadata::import_metadata,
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
            commands::projects::project_sources_add,
            commands::projects::project_sources_list,
            commands::projects::project_sources_remove,
            commands::projects::projects_archive,
            commands::projects::projects_create,
            commands::projects::projects_list,
            commands::projects::projects_rename,
            commands::projects::projects_unarchive,
            commands::search::search_all,
            commands::search::source_fts_body_set,
            commands::search::sources_fts_backfill,
            commands::secrets::llm_key_set,
            commands::secrets::llm_key_status,
            commands::secrets::llm_key_get,
            commands::secrets::llm_key_delete,
            commands::secrets::llm_settings_get,
            commands::secrets::llm_settings_set,
            commands::sources::source_delete,
            commands::sources::source_last_read_set,
            commands::sources::source_pdf_read,
            commands::sources::source_reading_status_set,
            commands::sources::sources_list,
            commands::sources::update_source_metadata,
            commands::store::store_write,
            commands::store::store_read,
            commands::store::store_delete,
            commands::tags::source_tags_get,
            commands::tags::source_tags_set,
        ]);

    let app = match builder.build(tauri::generate_context!()) {
        Ok(app) => app,
        Err(error) => {
            logging::error("app", "E_INTERNAL", "the app failed to start");
            eprintln!("researchSpace failed to start: {error}");
            std::process::exit(1);
        }
    };

    // The private model server is a child of this process; kill it on the way
    // out so no bundled model server outlives the app.
    app.run(|_handle, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            local_runtime::service::stop();
        }
    });
}

/// Shows the splash and arranges the handover to the main window.
///
/// The main window starts hidden (`visible: false` in `tauri.conf.json`), so the
/// first paint is the splash rather than a white frame. The handover runs on the
/// first of two signals: the renderer's `app:ready`, or [`READY_CAP`] after
/// startup. `done` makes the pair idempotent, so a late cap cannot steal focus
/// once the app is already visible.
fn watch_startup(app: tauri::AppHandle) {
    if let Some(splash) = app.get_webview_window(SPLASH_WINDOW) {
        let _ = splash.show();
        let _ = splash.set_focus();
    }

    let done = Arc::new(AtomicBool::new(false));

    let listen_app = app.clone();
    let listen_done = Arc::clone(&done);
    app.listen(APP_READY_EVENT, move |_event| {
        if !listen_done.swap(true, Ordering::SeqCst) {
            hand_over(&listen_app);
        }
    });

    let cap_app = app;
    let cap_done = done;
    std::thread::spawn(move || {
        std::thread::sleep(READY_CAP);
        if cap_done.swap(true, Ordering::SeqCst) {
            return;
        }
        let handover = cap_app.clone();
        // Window calls are proxied to the main thread; the result is irrelevant
        // here because closing happens best effort.
        let _ = cap_app.run_on_main_thread(move || hand_over(&handover));
    });
}

/// Reveals and focusses the main window, then closes the splash.
fn hand_over(app: &tauri::AppHandle) {
    if let Some(main) = app.get_webview_window(MAIN_WINDOW) {
        let _ = main.show();
        let _ = main.set_focus();
    }
    if let Some(splash) = app.get_webview_window(SPLASH_WINDOW) {
        let _ = splash.close();
    }
}
