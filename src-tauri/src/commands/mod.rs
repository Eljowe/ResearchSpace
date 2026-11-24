//! Command handlers exposed to the renderer.
//!
//! A handler validates its arguments, calls a module below the command layer,
//! and maps failures to `CommandError`. Long work is enqueued as a job instead.

pub mod annotations;
pub mod app;
pub mod backup;
pub mod board;
pub mod briefs;
pub mod diagnostics;
pub mod duplicates;
pub mod export;
pub mod extraction;
pub mod import;
pub mod import_queue;
pub mod local_llm;
pub mod local_runtime;
pub mod maintenance;
pub mod merge;
pub mod metadata;
pub mod note_refs;
pub mod notes;
pub mod projects;
pub mod search;
pub mod secrets;
pub mod sources;
pub mod store;
pub mod tags;

pub use annotations::{
    annotation_create, annotation_delete, annotation_reanchor, annotation_update, annotations_list,
    AnnotationResult, AnnotationsListResult,
};
pub use app::{app_info, AppInfo};
pub use backup::{backup_create, backup_list, backup_list_in, backup_restore, backup_restore_from};
pub use board::{
    board_edge_delete, board_edges_upsert, board_node_delete, board_nodes_upsert, board_state_get,
    board_viewport_write,
};
pub use briefs::{
    brief_get, brief_save, brief_usage_month, briefs_list, BriefGetResult, BriefResult,
    BriefsListResult,
};
pub use diagnostics::pdf_density_check;
pub use duplicates::{source_duplicates_scan, DuplicateScanRow, SourceDuplicatesScanResult};
pub use export::{export_save, sources_csl_list, ExportSaveResult};
pub use extraction::{
    extraction_cache_read, extraction_cache_write, ExtractionCacheRead, ExtractionCacheWrite,
    MissReason,
};
pub use import::{import_pdf, ImportResult};
pub use import_queue::{import_url, UrlImportResult, UrlPdfStatus};
pub use local_llm::{
    local_llm_complete, local_llm_status, LocalLlmInput, LocalLlmOutcome, LocalLlmStatus,
};
pub use local_runtime::{
    local_model_cancel, local_model_pull, local_model_state, local_runtime_cancel,
    local_runtime_install, local_runtime_state, local_service_start, local_service_status,
    local_service_stop, LocalServiceMode, LocalServiceStatus,
};
pub use maintenance::{
    maintenance_deleted_summary, maintenance_purge, DeletedSummary, PurgeFailure, PurgeResult,
};
pub use merge::{
    duplicate_status, link_source_file, merge_duplicate, LinkSourceFileResult, MergeDuplicateResult,
};
pub use metadata::{import_metadata, lookup_metadata};
pub use note_refs::{
    backlinks_for_source, note_refs_get, note_refs_list, note_refs_sync, passage_ref_save,
    BacklinksResult, NoteRefResult, NoteRefsListResult,
};
pub use notes::{notes_create, notes_delete, notes_get, notes_list, notes_update};
pub use projects::{
    project_sources_add, project_sources_list, project_sources_remove, projects_archive,
    projects_create, projects_list, projects_rename, projects_unarchive, ProjectResult,
    ProjectSourcesResult, ProjectsListResult,
};
pub use search::{
    search_all, source_fts_body_set, sources_fts_backfill, SearchResult, SourceBodyResult,
    SourcesBackfillResult,
};
pub use secrets::{
    llm_key_delete, llm_key_get, llm_key_set, llm_key_status, llm_settings_get, llm_settings_set,
    LlmKeyRead,
};
pub use sources::{
    source_delete, source_last_read_set, source_pdf_read, source_reading_status_set, sources_list,
    update_source_metadata, SourceDeleteResult, SourcePdfResult, SourceReadingStatusResult,
    SourcesListResult, UpdateSourceMetadataResult,
};
pub use store::{store_delete, store_read, store_write, StoredFile};
pub use tags::{source_tags_get, source_tags_set};
