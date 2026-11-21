//! Tauri entry point for researchSpace.
//!
//! The shell owns the window, filesystem, SQLite, and keychain. Business logic
//! lives in the modules under `commands`, `db`, `store`, `jobs`, and `ingest`;
//! commands are thin adapters that validate input and map errors.

pub mod commands;
pub mod error;

/// Builds and runs the desktop shell. Returns never on success.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        // Additional plugins (keychain, updater, ...) are registered here.
        .invoke_handler(tauri::generate_handler![commands::app::app_info]);

    if let Err(error) = builder.run(tauri::generate_context!()) {
        eprintln!("researchSpace failed to start: {error}");
        std::process::exit(1);
    }
}
