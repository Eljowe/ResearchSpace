//! Command handlers exposed to the renderer.
//!
//! A handler validates its arguments, calls a module below the command layer,
//! and maps failures to `CommandError`. Long work is enqueued as a job instead.

pub mod app;
pub mod import;
pub mod metadata;
pub mod notes;
pub mod secrets;
pub mod sources;
pub mod store;

pub use app::{app_info, AppInfo};
pub use import::{import_pdf, ImportResult};
pub use metadata::lookup_metadata;
pub use notes::{notes_create, notes_delete, notes_get, notes_list, notes_update};
pub use secrets::{
    llm_key_delete, llm_key_set, llm_key_status, llm_settings_get, llm_settings_set,
};
pub use sources::{update_source_metadata, UpdateSourceMetadataResult};
pub use store::{store_delete, store_read, store_write, StoredFile};
