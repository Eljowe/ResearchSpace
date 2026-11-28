//! Search commands.
//!
//! `search_all` is a thin adapter over `db::search`: it caps the limit and maps
//! database failures to `CommandError`. The payload and result are mirrored by
//! `searchPayloadSchema` and `searchResultSchema` in
//! `src/services/contracts.ts`; the typed client is `src/services/search.ts`.
//!
//! `source_fts_body_set` is the write side: after a successful extraction the
//! import queue sends the paper's text once. The command strips control
//! characters, caps the text at [`search::MAX_BODY_BYTES`], keeps a durable copy
//! under `sources/<id>/search-body.txt`, and updates only the `source_fts` row.
//! `sources_fts_backfill` reads those copies for every live source at startup,
//! so stored body text is re-indexed without re-opening each PDF. A source whose
//! text was never stored has no copy to read and is skipped.
//!
//! The stored file is deliberately not `text.json`: that name belongs to the
//! structured extraction (pages, char ranges) described in
//! `docs/ARCHITECTURE.md`. This file is the search copy only.

use std::path::PathBuf;

use rusqlite::Connection;
use serde::Serialize;
use serde_json::json;
use tauri::{Manager, State};

use crate::db::search::{self, SearchHit, MAX_BODY_BYTES, MAX_SEARCH_LIMIT};
use crate::db::{Db, DbError};
use crate::error::CommandError;
use crate::store::{paths, Store, StoreError};

/// File under `sources/<id>/` holding the text indexed into `source_fts.body`.
pub const SOURCE_BODY_FILE: &str = "search-body.txt";

/// `search_all` result; mirrors `searchResultSchema`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub results: Vec<SearchHit>,
    /// Whether any live source has an indexed body. `false` is the honest
    /// signal for the Search page's "indexed after import" hint.
    pub has_indexed_body: bool,
}

/// `source_fts_body_set` result.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct SourceBodyResult {
    pub bytes: usize,
}

/// `sources_fts_backfill` result.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct SourcesBackfillResult {
    pub updated: usize,
    pub skipped: usize,
    pub failed: usize,
}

fn database_error(error: DbError) -> CommandError {
    CommandError::internal("The search index could not be queried.")
        .with_details(json!({ "reason": error.to_string() }))
}

fn invalid_source_id(error: StoreError) -> CommandError {
    CommandError::validation(format!("That source id is not valid: {error}."))
        .with_details(json!({ "field": "sourceId" }))
}

/// Searches papers and notes. An empty query returns an empty list; an exotic
/// query is sanitised before it reaches FTS5. A `project_id` narrows the hits to
/// that project (papers must be members, notes are unfiled or in the project).
#[tauri::command]
pub fn search_all(
    db: State<'_, Db>,
    query: String,
    limit: Option<u32>,
    project_id: Option<String>,
) -> Result<SearchResult, CommandError> {
    let limit = limit.unwrap_or(MAX_SEARCH_LIMIT).clamp(1, MAX_SEARCH_LIMIT);
    let project_id = project_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());

    let (results, has_indexed_body) = db
        .with_connection(|connection| {
            let results = search::search_all(connection, &query, limit, project_id)?;
            let has_indexed_body = search::has_source_body(connection)?;
            Ok((results, has_indexed_body))
        })
        .map_err(|error| {
            CommandError::internal("The search index could not be queried.")
                .with_details(json!({ "reason": error.to_string() }))
        })?;

    Ok(SearchResult {
        results,
        has_indexed_body,
    })
}

/// Writes one source's extraction text to the search index and its durable
/// copy. An empty body is allowed and clears the index row.
#[tauri::command]
pub fn source_fts_body_set(
    app: tauri::AppHandle,
    db: State<'_, Db>,
    source_id: String,
    text: String,
) -> Result<SourceBodyResult, CommandError> {
    let store = open_store(&app)?;
    set_source_body_into(db.inner(), &store, &source_id, &text)
}

/// Reads every live source's stored body text and refreshes its FTS row.
///
/// Idempotent. A source with no stored text (not extracted yet, or a
/// metadata-only import) is `skipped`; a file that exists but cannot be read or
/// decoded is `failed`, and neither stops the sweep. A missing database row is
/// not an error here: the sweep simply has nothing to update.
#[tauri::command]
pub async fn sources_fts_backfill(
    app: tauri::AppHandle,
) -> Result<SourcesBackfillResult, CommandError> {
    tauri::async_runtime::spawn_blocking(move || {
        let store = open_store(&app)?;
        backfill_source_bodies(app.state::<Db>().inner(), &store)
    })
    .await
    .map_err(|error| CommandError::internal(format!("The backfill task failed: {error}")))?
}

/// Validates the id and cap, checks that the FTS row exists, stores the text,
/// then updates only `source_fts`.
pub(crate) fn set_source_body_into(
    db: &Db,
    store: &Store,
    source_id: &str,
    text: &str,
) -> Result<SourceBodyResult, CommandError> {
    paths::validate_segment(source_id, "source id").map_err(invalid_source_id)?;

    if text.len() > MAX_BODY_BYTES {
        return Err(CommandError::validation(format!(
            "Paper text must be at most {} MB.",
            MAX_BODY_BYTES / (1024 * 1024)
        ))
        .with_details(json!({
            "field": "text",
            "bytes": text.len(),
            "cap": MAX_BODY_BYTES,
        })));
    }

    let body = search::sanitize_body(text);

    // The row check runs before any file is written, so an unknown id leaves no
    // directory behind.
    let known = db
        .with_connection(|connection| search::has_source_body_row(connection, source_id))
        .map_err(database_error)?;
    if !known {
        return Err(CommandError::not_found(format!(
            "No source with id {source_id} has a search row."
        )));
    }

    // Durable copy first, index second: a crash between the two leaves the text
    // on disk for the startup backfill to index, never an indexed body with no
    // stored copy.
    let rel_path = store.write(source_id, SOURCE_BODY_FILE, body.as_bytes())?;

    let updated = db
        .with_connection(|connection| search::set_source_body(connection, source_id, &body))
        .map_err(database_error)?;
    if !updated {
        // The row was deleted between the check and the update; drop the copy
        // this call wrote so the source directory does not linger.
        if let Ok(copied) = store.resolve_stored(&rel_path) {
            let _ = std::fs::remove_file(copied);
        }
        return Err(CommandError::not_found(format!(
            "No source with id {source_id} has a search row."
        )));
    }

    Ok(SourceBodyResult { bytes: body.len() })
}

/// Sweeps every live source's stored body text into the FTS index.
pub(crate) fn backfill_source_bodies(
    db: &Db,
    store: &Store,
) -> Result<SourcesBackfillResult, CommandError> {
    let ids = live_source_ids(db).map_err(database_error)?;

    let mut result = SourcesBackfillResult {
        updated: 0,
        skipped: 0,
        failed: 0,
    };

    for id in ids {
        if paths::validate_segment(&id, "source id").is_err() {
            result.failed += 1;
            continue;
        }

        let body = match store.read(&id, SOURCE_BODY_FILE) {
            Ok(bytes) => match String::from_utf8(bytes) {
                Ok(text) => search::sanitize_body(&text),
                Err(_) => {
                    result.failed += 1;
                    continue;
                }
            },
            Err(StoreError::NotFound(_)) => {
                result.skipped += 1;
                continue;
            }
            Err(_) => {
                result.failed += 1;
                continue;
            }
        };

        match db.with_connection(|connection| search::set_source_body(connection, &id, &body)) {
            Ok(true) => result.updated += 1,
            Ok(false) => result.skipped += 1,
            Err(_) => result.failed += 1,
        }
    }

    Ok(result)
}

fn live_source_ids(db: &Db) -> Result<Vec<String>, DbError> {
    db.with_connection(|connection: &Connection| {
        let mut statement =
            connection.prepare("SELECT id FROM sources WHERE deleted_at IS NULL ORDER BY id")?;
        let ids = statement
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(ids)
    })
}

fn open_store(app: &tauri::AppHandle) -> Result<Store, CommandError> {
    let data_dir: PathBuf = app.path().app_data_dir().map_err(|error| {
        CommandError::internal(format!("Cannot resolve the app data directory: {error}"))
    })?;
    Ok(Store::open(data_dir)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::DB_FILE_NAME;
    use crate::error::ErrorCode;
    use crate::testing::TempDir;
    use rusqlite::params;

    struct Env {
        temp: TempDir,
        db: Db,
        store: Store,
    }

    impl Env {
        fn new(prefix: &str) -> Self {
            let temp = TempDir::new(prefix);
            let db = Db::open(temp.join(DB_FILE_NAME)).expect("the database should open");
            let store = Store::open(temp.path()).expect("the store should open");
            Self { temp, db, store }
        }

        fn insert_source(&self, id: &str, title: &str) {
            self.db
                .with_connection(|connection| {
                    connection.execute(
                        "INSERT INTO sources (id, csl_json, cite_key, title, authors_text, abstract)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                        params![id, r#"{"id":"x"}"#, format!("key-{id}"), title, "Doe, Jane", ""],
                    )?;
                    Ok(())
                })
                .expect("the source row should insert");
        }

        fn search(&self, query: &str) -> Vec<SearchHit> {
            self.db
                .with_connection(|connection| search::search_all(connection, query, 10, None))
                .expect("the search should run")
        }

        fn has_indexed_body(&self) -> bool {
            self.db
                .with_connection(search::has_source_body)
                .expect("the body check should run")
        }
    }

    #[test]
    fn sets_body_and_search_finds_a_sentence_from_it() {
        let env = Env::new("search-body-set");
        env.insert_source("src-1", "An unrelated title");

        let text = "The method couples sparse routing with a learned gate.";
        let result =
            set_source_body_into(&env.db, &env.store, "src-1", text).expect("the body should set");

        assert_eq!(result.bytes, text.len());
        assert_eq!(
            env.store
                .read("src-1", SOURCE_BODY_FILE)
                .expect("the copy should be readable"),
            text.as_bytes()
        );

        let hits = env.search("couples");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, "src-1");
        assert!(hits[0].snippet.contains("couples"));
        assert!(env.has_indexed_body());

        let title: String = env
            .db
            .with_connection(|connection| {
                Ok(connection.query_row(
                    "SELECT title FROM sources WHERE id = 'src-1'",
                    [],
                    |row| row.get(0),
                )?)
            })
            .expect("the source row should be readable");
        assert_eq!(title, "An unrelated title", "sources must stay untouched");
    }

    #[test]
    fn reports_an_unknown_id_as_not_found_without_writing_a_file() {
        let env = Env::new("search-body-unknown");

        let error = set_source_body_into(&env.db, &env.store, "src-missing", "text")
            .expect_err("an unknown source must be reported");

        assert_eq!(error.code, ErrorCode::NotFound);
        assert!(matches!(
            env.store.read("src-missing", SOURCE_BODY_FILE),
            Err(StoreError::NotFound(_))
        ));
    }

    #[test]
    fn rejects_over_cap_text_before_writing() {
        let env = Env::new("search-body-over-cap");
        env.insert_source("src-1", "A title");
        let text = "a".repeat(MAX_BODY_BYTES + 1);

        let error = set_source_body_into(&env.db, &env.store, "src-1", &text)
            .expect_err("an over-cap body must be rejected");

        assert_eq!(error.code, ErrorCode::Validation);
        assert!(matches!(
            env.store.read("src-1", SOURCE_BODY_FILE),
            Err(StoreError::NotFound(_))
        ));
        assert!(!env.has_indexed_body());
    }

    #[test]
    fn empty_text_is_allowed_and_clears_the_index() {
        let env = Env::new("search-body-empty");
        env.insert_source("src-1", "A title");

        set_source_body_into(&env.db, &env.store, "src-1", "indexed text")
            .expect("the first body should set");
        let result = set_source_body_into(&env.db, &env.store, "src-1", "")
            .expect("clearing the body should succeed");

        assert_eq!(result.bytes, 0);
        assert!(env.store.read("src-1", SOURCE_BODY_FILE).is_ok());
        assert!(env.search("indexed").is_empty());
        assert!(!env.has_indexed_body());
    }

    #[test]
    fn strips_nul_and_control_characters_from_the_copy_and_the_index() {
        let env = Env::new("search-body-control");
        env.insert_source("src-1", "A title");

        let result =
            set_source_body_into(&env.db, &env.store, "src-1", "alpha\u{0} beta\u{7} gamma")
                .expect("the body should set");

        assert_eq!(result.bytes, "alpha beta gamma".len());
        assert_eq!(
            env.store
                .read("src-1", SOURCE_BODY_FILE)
                .expect("the copy should be readable"),
            b"alpha beta gamma"
        );
        assert_eq!(env.search("gamma").len(), 1);
    }

    #[test]
    fn rejects_traversal_ids_before_touching_storage() {
        let env = Env::new("search-body-invalid");

        for id in ["", "..", "../escape", "a/b", "/etc/passwd"] {
            let error = set_source_body_into(&env.db, &env.store, id, "text")
                .expect_err("an invalid id must be rejected");
            assert_eq!(error.code, ErrorCode::Validation, "accepted {id}");
        }
    }

    #[test]
    fn backfill_indexes_stored_sources_and_skips_one_without_text() {
        let env = Env::new("search-backfill");
        env.insert_source("src-1", "First paper");
        env.insert_source("src-2", "Second paper");
        env.insert_source("src-3", "Untouched paper");

        env.store
            .write(
                "src-1",
                SOURCE_BODY_FILE,
                b"The first paper studies diffusion models.",
            )
            .expect("the first body should write");
        env.store
            .write(
                "src-2",
                SOURCE_BODY_FILE,
                b"The second paper studies\x07 retrieval.",
            )
            .expect("the second body should write");

        let first = backfill_source_bodies(&env.db, &env.store).expect("the sweep should run");
        assert_eq!(
            first,
            SourcesBackfillResult {
                updated: 2,
                skipped: 1,
                failed: 0
            }
        );

        // Idempotent: the same rows are rewritten, no error, no extra skips.
        let second = backfill_source_bodies(&env.db, &env.store).expect("the sweep should rerun");
        assert_eq!(second, first);

        assert_eq!(env.search("diffusion").len(), 1);
        assert_eq!(env.search("retrieval").len(), 1);
        assert_eq!(env.search("Untouched").len(), 1, "titles still match");
        assert!(env.has_indexed_body());
    }

    #[test]
    fn backfill_ignores_soft_deleted_sources() {
        let env = Env::new("search-backfill-deleted");
        env.insert_source("src-live", "Live paper");
        env.insert_source("src-gone", "Deleted paper");
        env.store
            .write("src-live", SOURCE_BODY_FILE, b"live body text")
            .expect("the live body should write");
        env.store
            .write("src-gone", SOURCE_BODY_FILE, b"deleted body text")
            .expect("the deleted body should write");

        env.db
            .with_connection(|connection| {
                connection.execute(
                    "UPDATE sources SET deleted_at = '2026-11-21T10:00:00.000Z'
                      WHERE id = 'src-gone'",
                    [],
                )?;
                Ok(())
            })
            .expect("the soft delete should succeed");

        let result = backfill_source_bodies(&env.db, &env.store).expect("the sweep should run");

        assert_eq!(
            result,
            SourcesBackfillResult {
                updated: 1,
                skipped: 0,
                failed: 0
            }
        );
        assert!(env.search("deleted").is_empty());
    }

    #[test]
    fn backfill_counts_an_unreadable_body_as_failed_and_keeps_going() {
        let env = Env::new("search-backfill-failed");
        env.insert_source("src-bad", "Broken paper");
        env.insert_source("src-good", "Good paper");
        env.store
            .write("src-bad", SOURCE_BODY_FILE, &[0xff, 0xfe])
            .expect("the invalid body should write");
        env.store
            .write("src-good", SOURCE_BODY_FILE, b"good body text")
            .expect("the good body should write");

        let result = backfill_source_bodies(&env.db, &env.store).expect("the sweep should run");

        assert_eq!(
            result,
            SourcesBackfillResult {
                updated: 1,
                skipped: 0,
                failed: 1
            }
        );
        assert_eq!(env.search("good").len(), 1);
    }

    #[test]
    fn leaves_the_temporary_directory_with_only_expected_files() {
        // Guards the naming decision: the search copy is its own file, never
        // `text.json`, which is reserved for the structured extraction.
        let env = Env::new("search-body-file");
        env.insert_source("src-1", "A title");
        set_source_body_into(&env.db, &env.store, "src-1", "body").expect("the body should set");

        assert!(env
            .temp
            .path()
            .join("sources")
            .join("src-1")
            .join(SOURCE_BODY_FILE)
            .is_file());
        assert!(!env
            .temp
            .path()
            .join("sources")
            .join("src-1")
            .join("text.json")
            .exists());
    }
}
