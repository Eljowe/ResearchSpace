//! URL import and the server-side half of the multi-file import queue
//! (TASKS M1-08, M1-09).
//!
//! The queue itself lives in the renderer (`src/services/importQueue.ts`): it
//! runs the existing `import_pdf`, `lookup_metadata`, and `link_source_file`
//! commands one at a time, so no partial source row can exist. This module adds
//! the one source the queue cannot compose from those commands: a URL, whose
//! bytes (or landing-page metadata) have to be fetched before the normal import
//! path can run.
//!
//! `import_url` resolves one URL through [`metadata::url`], then:
//!
//! - writes PDF bytes to a temporary file and hands it to `import_pdf_into`,
//!   so hashing, duplicate detection, the atomic store copy, and the two rows
//!   are exactly the local-file path;
//! - or inserts a source row with no file when the page carried citation
//!   metadata but no PDF (`metadata-only`).
//!
//! The result is mirrored by `urlImportResultSchema` in
//! `src/services/contracts.ts`; the typed client is `src/services/urlImport.ts`.

use std::path::Path;

use serde::Serialize;
use serde_json::Value;
use tauri::Manager;
use uuid::Uuid;

use crate::commands::import::{import_pdf_into, lock_imports, ImportResult};
use crate::db::merge::{self, DuplicateCandidate};
use crate::db::sources;
use crate::db::{Db, DbError};
use crate::error::CommandError;
use crate::metadata::convert::CslItem;
use crate::metadata::url::{self, ReqwestUrlFetcher, UrlError};
use crate::store::Store;

/// Whether the URL's PDF was new or already known.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum UrlPdfStatus {
    Imported,
    Duplicate,
}

/// What one URL import did, as seen by the renderer.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind")]
pub enum UrlImportResult {
    /// A PDF was (or already was) imported; `sourceId` names the source row.
    #[serde(rename = "pdf")]
    Pdf {
        #[serde(rename = "sourceId")]
        source_id: String,
        status: UrlPdfStatus,
    },
    /// A landing page with citation metadata but no PDF; no file row was made.
    #[serde(rename = "metadata-only")]
    MetadataOnly {
        #[serde(rename = "sourceId")]
        source_id: String,
        csl: Value,
    },
    /// The page's DOI already belongs to a source; nothing was inserted.
    #[serde(rename = "duplicate")]
    Duplicate {
        #[serde(rename = "sourceId")]
        source_id: String,
    },
}

/// Fetches and imports one https URL.
#[tauri::command]
pub async fn import_url(
    app: tauri::AppHandle,
    url: String,
) -> Result<UrlImportResult, CommandError> {
    // The download runs outside the import lock, so a slow server never blocks
    // a local import; only the database and store writes below are serialised.
    let resolved = tauri::async_runtime::spawn_blocking(move || {
        let fetcher = ReqwestUrlFetcher::new().map_err(CommandError::from)?;
        url::resolve_url(&url, &fetcher).map_err(CommandError::from)
    })
    .await
    .map_err(|error| CommandError::internal(format!("The URL import task failed: {error}")))??;

    tauri::async_runtime::spawn_blocking(move || {
        let data_dir = app.path().app_data_dir().map_err(|error| {
            CommandError::internal(format!("Cannot resolve the app data directory: {error}"))
        })?;
        let store = Store::open(data_dir)?;
        let database = app.state::<Db>();
        let _guard = lock_imports();
        import_resolved_into(database.inner(), &store, resolved)
    })
    .await
    .map_err(|error| CommandError::internal(format!("The URL import task failed: {error}")))?
}

/// The command body, testable with a scripted fetcher and a temp store.
#[cfg(test)]
pub(crate) fn import_url_into(
    db: &Db,
    store: &Store,
    url: &str,
    fetcher: &dyn url::UrlFetcher,
) -> Result<UrlImportResult, CommandError> {
    let resolved = url::resolve_url(url, fetcher).map_err(CommandError::from)?;
    let _guard = lock_imports();
    import_resolved_into(db, store, resolved)
}

/// Records an already fetched URL result: PDF bytes through the local import
/// path, or a metadata-only source when the page carried no PDF.
pub(crate) fn import_resolved_into(
    db: &Db,
    store: &Store,
    url::UrlResolution {
        resolved_url,
        pdf,
        metadata,
    }: url::UrlResolution,
) -> Result<UrlImportResult, CommandError> {
    if let Some(bytes) = pdf {
        let imported = import_pdf_bytes(db, store, &bytes)?;
        let (source_id, status) = match imported {
            ImportResult::Imported {
                source_id,
                warning: _,
            } => (source_id, UrlPdfStatus::Imported),
            ImportResult::Duplicate { source_id } => (source_id, UrlPdfStatus::Duplicate),
        };

        if status == UrlPdfStatus::Imported {
            // Metadata is a nicety: the PDF is already stored and recorded, so a
            // failure here must not turn a successful import into an error.
            let csl = metadata.unwrap_or_else(|| {
                let mut csl = CslItem::new(source_id.clone(), "document");
                csl.title = Some(title_from_url(&resolved_url));
                csl
            });
            let _ = apply_metadata(db, &source_id, &csl);
        }

        return Ok(UrlImportResult::Pdf { source_id, status });
    }

    let Some(csl) = metadata else {
        // `resolve_url` only returns no PDF and no metadata for a page it
        // rejected; reaching this branch would be a resolver bug.
        return Err(CommandError::internal(
            "The URL resolved to neither a PDF nor citation metadata.",
        ));
    };

    if let Some(doi) = csl.doi.as_deref() {
        if let Some(existing) = existing_doi_source(db, doi)? {
            return Ok(UrlImportResult::Duplicate {
                source_id: existing,
            });
        }
    }

    let source_id = insert_metadata_only_source(db, &csl)?;
    let mut stored = serde_json::to_value(&csl).map_err(|error| {
        CommandError::internal(format!(
            "The page metadata could not be serialised: {error}"
        ))
    })?;
    stored["id"] = Value::String(source_id.clone());

    Ok(UrlImportResult::MetadataOnly {
        source_id,
        csl: stored,
    })
}

/// Writes the fetched bytes to a staged `.pdf` inside the app data directory and
/// reuses the local import.
///
/// The staged file exists only for the duration of the call, so the hash, the
/// store copy, and the rollback behaviour are the ones `import_pdf` already
/// guarantees, and the `StagedFile` guard removes it afterwards. Nothing is
/// written to the system temp directory, which may be outside the user's
/// profile.
fn import_pdf_bytes(db: &Db, store: &Store, bytes: &[u8]) -> Result<ImportResult, CommandError> {
    let name = format!("researchspace-url-{}.pdf", Uuid::now_v7());
    let staged = store.stage(&name, bytes).map_err(|error| {
        CommandError::io(format!(
            "The downloaded PDF could not be written to a temporary file: {error}"
        ))
    })?;

    import_pdf_into(db, store, staged.path())
}

/// Applies citation metadata to an already imported source.
fn apply_metadata(db: &Db, source_id: &str, csl: &CslItem) -> Result<(), CommandError> {
    let mut csl = csl.clone();
    csl.id = source_id.to_string();
    let value = serde_json::to_value(&csl).map_err(|error| {
        CommandError::internal(format!(
            "The page metadata could not be serialised: {error}"
        ))
    })?;

    db.with_connection(|connection| {
        Ok(sources::update_source_metadata(
            connection, source_id, &value,
        ))
    })
    .map_err(database_error)?
    .map(|_| ())
    .map_err(CommandError::from)
}

/// Finds a live source that already carries `doi`.
pub(crate) fn existing_doi_source(db: &Db, doi: &str) -> Result<Option<String>, CommandError> {
    let candidate = DuplicateCandidate {
        content_hash: None,
        doi: Some(doi),
        cite_key: None,
    };
    let status = db
        .with_connection(|connection| Ok(merge::duplicate_status(connection, &candidate)))
        .map_err(database_error)?
        .map_err(CommandError::from)?;
    Ok(status.existing_source_id)
}

/// Inserts a source row with no `source_files` row.
///
/// `update_source_metadata` is the one write path that derives the CSL columns
/// and the cite key, so the row is inserted with a placeholder and immediately
/// updated. A failed update deletes the placeholder, leaving no partial row.
fn insert_metadata_only_source(db: &Db, csl: &CslItem) -> Result<String, CommandError> {
    let value = serde_json::to_value(csl).map_err(|error| {
        CommandError::internal(format!(
            "The page metadata could not be serialised: {error}"
        ))
    })?;
    insert_metadata_only_source_value(db, &value, None)
}

/// The same insert path for a CSL record the caller already holds as JSON.
///
/// `arxiv_id` is written on the placeholder insert: `update_source_metadata`
/// derives the DOI but not the arXiv identifier, and the caller has validated
/// the id before getting here.
pub(crate) fn insert_metadata_only_source_value(
    db: &Db,
    csl: &Value,
    arxiv_id: Option<&str>,
) -> Result<String, CommandError> {
    let Some(object) = csl.as_object() else {
        return Err(
            CommandError::validation("CSL metadata must be a JSON object.")
                .with_details(serde_json::json!({ "field": "csl" })),
        );
    };

    let source_id = Uuid::now_v7().to_string();
    let title = object
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|title| !title.is_empty())
        .unwrap_or("Untitled")
        .to_string();
    let placeholder_csl = serde_json::json!({
        "id": &source_id,
        "type": "document",
        "title": &title,
    })
    .to_string();
    let short: String = source_id.chars().take(8).collect();
    let cite_key = format!("import-{short}");

    db.with_connection(|connection| {
        connection.execute(
            "INSERT INTO sources (id, csl_json, cite_key, title, metadata_incomplete, arxiv_id)
             VALUES (:id, :csl_json, :cite_key, :title, 1, :arxiv_id)",
            rusqlite::named_params! {
                ":id": &source_id,
                ":csl_json": &placeholder_csl,
                ":cite_key": &cite_key,
                ":title": &title,
                ":arxiv_id": arxiv_id,
            },
        )?;
        Ok(())
    })
    .map_err(database_error)?;

    let mut stored = csl.clone();
    if let Some(object) = stored.as_object_mut() {
        object.insert("id".to_string(), Value::String(source_id.clone()));
    }

    match db.with_connection(|connection| {
        Ok(sources::update_source_metadata(
            connection, &source_id, &stored,
        ))
    }) {
        Ok(Ok(_)) => Ok(source_id),
        Ok(Err(error)) => {
            remove_placeholder_source(db, &source_id);
            Err(CommandError::from(error))
        }
        Err(error) => {
            remove_placeholder_source(db, &source_id);
            Err(database_error(error))
        }
    }
}

fn remove_placeholder_source(db: &Db, source_id: &str) {
    let _ = db.with_connection(|connection| {
        connection.execute(
            "DELETE FROM sources WHERE id = :id",
            rusqlite::named_params! { ":id": source_id },
        )?;
        Ok(())
    });
}

/// A human title for a direct PDF: the last path segment without `.pdf`, or
/// the host when the path says nothing.
fn title_from_url(url: &str) -> String {
    let without_query = url.split(['?', '#']).next().unwrap_or(url);
    let after_scheme = without_query
        .strip_prefix("https://")
        .or_else(|| without_query.strip_prefix("http://"))
        .unwrap_or(without_query);
    let (authority, path) = match after_scheme.find('/') {
        Some(index) => (&after_scheme[..index], &after_scheme[index..]),
        None => (after_scheme, ""),
    };

    let segment = Path::new(path)
        .file_stem()
        .map(|stem| stem.to_string_lossy().trim().to_string())
        .filter(|stem| !stem.is_empty());

    match segment {
        Some(segment) => segment,
        None if !authority.is_empty() => authority.to_string(),
        None => "Imported from URL".to_string(),
    }
}

fn database_error(error: DbError) -> CommandError {
    CommandError::internal("The library database could not record the URL import.")
        .with_details(serde_json::json!({ "reason": error.to_string() }))
}

impl From<UrlError> for CommandError {
    fn from(error: UrlError) -> Self {
        match error {
            UrlError::Validation(message) => CommandError::validation(message)
                .with_details(serde_json::json!({ "field": "url" })),
            UrlError::NotFound(message) => CommandError::not_found(message),
            UrlError::Transport(message) => CommandError::metadata_upstream(message),
            UrlError::TooLarge(message) => CommandError::validation(message)
                .with_details(serde_json::json!({ "field": "url" })),
            UrlError::NotPdf(message) => CommandError::pdf_corrupt(message)
                .with_details(serde_json::json!({ "field": "url" })),
            UrlError::NotAPaperPage => CommandError::validation(error.to_string())
                .with_details(serde_json::json!({ "field": "url" })),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::projects;
    use crate::db::sources_list::{self, SortOrder, SourceSort};
    use crate::error::ErrorCode;
    use crate::metadata::url::{FetchedResponse, HostPolicy, UrlFetcher};
    use crate::testing::TempDir;
    use std::collections::VecDeque;
    use std::sync::{Arc, Mutex};

    const PDF_BYTES: &[u8] = b"%PDF-1.4\n\
1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n\
2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n\
3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n\
trailer\n<< /Size 4 /Root 1 0 R >>\n%%EOF\n";

    fn html(body: &str) -> Vec<u8> {
        body.as_bytes().to_vec()
    }

    fn fetched(content_type: &str, body: Vec<u8>) -> Result<FetchedResponse, UrlError> {
        Ok(FetchedResponse {
            status: 200,
            content_type: Some(content_type.to_string()),
            url: String::new(),
            body,
        })
    }

    struct ScriptedFetcher {
        heads: Mutex<VecDeque<Result<FetchedResponse, UrlError>>>,
        gets: Mutex<VecDeque<Result<FetchedResponse, UrlError>>>,
    }

    impl ScriptedFetcher {
        fn new(
            heads: Vec<Result<FetchedResponse, UrlError>>,
            gets: Vec<Result<FetchedResponse, UrlError>>,
        ) -> Self {
            Self {
                heads: Mutex::new(heads.into()),
                gets: Mutex::new(gets.into()),
            }
        }
    }

    impl UrlFetcher for ScriptedFetcher {
        fn head(&self, url: &str) -> Result<FetchedResponse, UrlError> {
            self.heads
                .lock()
                .expect("the head script should be available")
                .pop_front()
                .map(|response| {
                    response.map(|mut fetched| {
                        fetched.url = url.to_string();
                        fetched
                    })
                })
                .unwrap_or(Err(UrlError::Transport("no scripted HEAD".to_string())))
        }

        fn get(&self, url: &str, _max_bytes: u64) -> Result<FetchedResponse, UrlError> {
            self.gets
                .lock()
                .expect("the get script should be available")
                .pop_front()
                .map(|response| {
                    response.map(|mut fetched| {
                        fetched.url = url.to_string();
                        fetched
                    })
                })
                .unwrap_or(Err(UrlError::Transport("no scripted GET".to_string())))
        }

        fn check_target(&self, url: &str) -> Result<(), UrlError> {
            // These tests are about staging, not the address policy: every host
            // they name resolves to one public address, never to the network.
            HostPolicy::with_resolver(Arc::new(PublicResolver)).check(url)
        }
    }

    /// Resolves every name to one public address, so no test touches DNS.
    struct PublicResolver;

    impl crate::metadata::url::HostResolver for PublicResolver {
        fn resolve(&self, _host: &str, _port: u16) -> Result<Vec<std::net::IpAddr>, UrlError> {
            Ok(vec![std::net::IpAddr::from([93, 184, 216, 34])])
        }
    }

    struct Env {
        _temp: TempDir,
        db: Db,
        store: Store,
    }

    impl Env {
        fn new(prefix: &str) -> Self {
            let temp = TempDir::new(prefix);
            let db = Db::open(temp.join("researchspace.db")).expect("the database should open");
            let store = Store::open(temp.path()).expect("the store should open");
            Self {
                _temp: temp,
                db,
                store,
            }
        }

        fn counts(&self) -> (i64, i64) {
            self.db
                .with_connection(|connection| {
                    let sources: i64 =
                        connection
                            .query_row("SELECT COUNT(*) FROM sources", [], |row| row.get(0))?;
                    let files: i64 =
                        connection
                            .query_row("SELECT COUNT(*) FROM source_files", [], |row| row.get(0))?;
                    Ok((sources, files))
                })
                .expect("row counts should be readable")
        }

        fn source(&self, id: &str) -> (String, Option<String>, i64) {
            self.db
                .with_connection(|connection| {
                    Ok(connection.query_row(
                        "SELECT title, doi, metadata_incomplete FROM sources WHERE id = ?1",
                        [id],
                        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                    )?)
                })
                .expect("the source row should be readable")
        }

        fn stored_bytes(&self, source_id: &str) -> Vec<u8> {
            self.store
                .read(source_id, crate::store::ORIGINAL_FILE)
                .expect("the stored PDF should be readable")
        }
    }

    #[test]
    fn imports_a_direct_pdf_through_the_local_import_path() {
        let env = Env::new("url-direct-pdf");
        let fetcher = ScriptedFetcher::new(
            vec![fetched("application/pdf", Vec::new())],
            vec![fetched("application/pdf", PDF_BYTES.to_vec())],
        );

        let result = import_url_into(
            &env.db,
            &env.store,
            "https://example.test/files/attention.pdf",
            &fetcher,
        )
        .expect("the PDF should import");

        let UrlImportResult::Pdf { source_id, status } = result else {
            panic!("expected a PDF result, got {result:?}");
        };
        assert_eq!(status, UrlPdfStatus::Imported);
        assert_eq!(env.counts(), (1, 1));
        assert_eq!(env.stored_bytes(&source_id), PDF_BYTES);
        assert_eq!(env.source(&source_id).0, "attention");
    }

    #[test]
    fn stages_the_download_inside_the_app_data_folder_and_removes_it() {
        let env = Env::new("url-staging");
        let fetcher = ScriptedFetcher::new(
            vec![fetched("application/pdf", Vec::new())],
            vec![fetched("application/pdf", PDF_BYTES.to_vec())],
        );

        import_url_into(
            &env.db,
            &env.store,
            "https://example.test/files/attention.pdf",
            &fetcher,
        )
        .expect("the PDF should import");

        let staging = env.store.temp_dir().expect("tmp/ should exist");
        assert!(
            staging.starts_with(env.store.root()),
            "downloads stage under the app data folder, not the system temp dir"
        );
        let leftovers: Vec<_> = std::fs::read_dir(&staging)
            .expect("tmp/ should be readable")
            .filter_map(Result::ok)
            .collect();
        assert!(
            leftovers.is_empty(),
            "the staged file is removed after the import: {leftovers:?}"
        );
    }

    #[test]
    fn imports_the_aalto_pdf_url_then_lists_it_in_a_project() {
        let env = Env::new("url-aalto-project");
        let url = "https://aaltodoc.aalto.fi/server/api/core/bitstreams/d2aaa0f5-4d76-4342-8472-2694f68faabe/content";
        let fetcher = ScriptedFetcher::new(
            vec![fetched("application/pdf;charset=UTF-8", Vec::new())],
            vec![fetched("application/pdf;charset=UTF-8", PDF_BYTES.to_vec())],
        );

        let result = import_url_into(&env.db, &env.store, url, &fetcher)
            .expect("the Aalto URL should import as a direct PDF");

        let UrlImportResult::Pdf { source_id, status } = result else {
            panic!("expected a PDF result, got {result:?}");
        };
        assert_eq!(status, UrlPdfStatus::Imported);
        assert_eq!(env.counts(), (1, 1), "one source and one stored file row");
        assert_eq!(env.stored_bytes(&source_id), PDF_BYTES);
        assert_eq!(env.source(&source_id).0, "content");

        // A second, unrelated source proves the project filter narrows the list.
        env.db
            .with_connection(|connection| {
                connection.execute(
                    "INSERT INTO sources (id, csl_json, cite_key, title)
                     VALUES ('src-other',
                             '{\"id\":\"src-other\",\"type\":\"document\",\"title\":\"Other\"}',
                             'other2020', 'Other')",
                    [],
                )?;
                Ok(())
            })
            .expect("the unrelated source should insert");

        let project = env
            .db
            .with_connection(|connection| Ok(projects::create_project(connection, "Aalto")))
            .expect("the connection should be available")
            .expect("the project should be created");
        let membership = env
            .db
            .with_connection(|connection| {
                Ok(projects::add_project_source(
                    connection,
                    &project.id,
                    &source_id,
                ))
            })
            .expect("the connection should be available")
            .expect("the imported source should join the project");
        assert!(membership.added);
        assert_eq!(membership.source_count, 1);

        let scoped = env
            .db
            .with_connection(|connection| {
                Ok(sources_list::list_sources(
                    connection,
                    SourceSort::Added,
                    SortOrder::Desc,
                    None,
                    None,
                    Some(&project.id),
                ))
            })
            .expect("the connection should be available")
            .expect("the project list should be readable");
        assert_eq!(scoped.len(), 1, "the project list must exclude non-members");
        assert_eq!(scoped[0].id, source_id);
        assert_eq!(scoped[0].title, "content");
    }

    #[test]
    fn a_second_identical_url_import_reports_a_duplicate() {
        let env = Env::new("url-duplicate");
        let mut heads = Vec::new();
        let mut gets = Vec::new();
        for _ in 0..2 {
            heads.push(fetched("application/pdf", Vec::new()));
            gets.push(fetched("application/pdf", PDF_BYTES.to_vec()));
        }
        let fetcher = ScriptedFetcher::new(heads, gets);

        let first = import_url_into(
            &env.db,
            &env.store,
            "https://example.test/files/attention.pdf",
            &fetcher,
        )
        .expect("the first import should succeed");
        let second = import_url_into(
            &env.db,
            &env.store,
            "https://example.test/files/attention.pdf",
            &fetcher,
        )
        .expect("the second import should report a duplicate");

        let (first_id, second_status) = match (first, second) {
            (UrlImportResult::Pdf { source_id, .. }, UrlImportResult::Pdf { status, .. }) => {
                (source_id, status)
            }
            other => panic!("expected two PDF results, got {other:?}"),
        };
        assert_eq!(second_status, UrlPdfStatus::Duplicate);
        assert_eq!(env.counts(), (1, 1));
        assert_eq!(env.stored_bytes(&first_id), PDF_BYTES);
    }

    #[test]
    fn chains_a_landing_page_to_its_pdf_and_applies_citation_metadata() {
        let env = Env::new("url-landing-chain");
        let page = r#"<html><head>
            <meta name="citation_title" content="Attention Is All You Need">
            <meta name="citation_author" content="Ashish Vaswani">
            <meta name="citation_doi" content="10.5555/ATTENTION">
            <meta name="citation_publication_date" content="2017">
            <meta name="citation_pdf_url" content="/files/attention.pdf">
        </head></html>"#;
        let fetcher = ScriptedFetcher::new(
            vec![fetched("text/html", Vec::new())],
            vec![
                fetched("text/html", html(page)),
                fetched("application/pdf", PDF_BYTES.to_vec()),
            ],
        );

        let result = import_url_into(
            &env.db,
            &env.store,
            "https://example.test/articles/attention",
            &fetcher,
        )
        .expect("the landing page should import its PDF");

        let UrlImportResult::Pdf { source_id, status } = result else {
            panic!("expected a PDF result, got {result:?}");
        };
        assert_eq!(status, UrlPdfStatus::Imported);
        let (title, doi, incomplete) = env.source(&source_id);
        assert_eq!(title, "Attention Is All You Need");
        assert_eq!(doi.as_deref(), Some("10.5555/attention"));
        assert_eq!(incomplete, 0, "complete metadata must clear the flag");
        assert_eq!(env.counts(), (1, 1));
    }

    #[test]
    fn inserts_a_metadata_only_source_with_no_file() {
        let env = Env::new("url-metadata-only");
        let page = r#"<html><head>
            <meta name="citation_title" content="A paper without a PDF">
            <meta name="citation_author" content="Ada Lovelace">
            <meta name="citation_doi" content="10.5555/NOPDF">
            <meta name="citation_journal_title" content="Journal of Tests">
        </head></html>"#;
        let fetcher = ScriptedFetcher::new(
            vec![fetched("text/html", Vec::new())],
            vec![fetched("text/html", html(page))],
        );

        let result = import_url_into(
            &env.db,
            &env.store,
            "https://example.test/articles/nopdf",
            &fetcher,
        )
        .expect("the page should become a metadata-only source");

        let UrlImportResult::MetadataOnly { source_id, csl } = result else {
            panic!("expected metadata-only, got {result:?}");
        };
        assert_eq!(env.counts(), (1, 0), "no source_files row may exist");
        assert_eq!(env.source(&source_id).0, "A paper without a PDF");
        assert_eq!(csl["DOI"], "10.5555/nopdf");
        assert_eq!(csl["id"].as_str(), Some(source_id.as_str()));
    }

    #[test]
    fn reports_a_page_doi_that_already_exists_as_a_duplicate() {
        let env = Env::new("url-doi-duplicate");
        env.db
            .with_connection(|connection| {
                connection.execute(
                    "INSERT INTO sources (id, csl_json, cite_key, title, doi)
                     VALUES ('src-existing',
                             '{\"id\":\"src-existing\",\"type\":\"document\",\"title\":\"Existing\"}',
                             'existing2020', 'Existing', '10.5555/nopdf')",
                    [],
                )?;
                Ok(())
            })
            .expect("the existing source should insert");

        let page = r#"<html><head>
            <meta name="citation_title" content="A paper without a PDF">
            <meta name="citation_doi" content="10.5555/NOPDF">
        </head></html>"#;
        let fetcher = ScriptedFetcher::new(
            vec![fetched("text/html", Vec::new())],
            vec![fetched("text/html", html(page))],
        );

        let result = import_url_into(
            &env.db,
            &env.store,
            "https://example.test/articles/nopdf",
            &fetcher,
        )
        .expect("the duplicate DOI should be reported, not inserted");

        assert_eq!(
            result,
            UrlImportResult::Duplicate {
                source_id: "src-existing".to_string()
            }
        );
        assert_eq!(env.counts(), (1, 0));
    }

    #[test]
    fn rejects_a_non_pdf_with_the_pdf_corrupt_code() {
        let env = Env::new("url-not-pdf");
        let fetcher = ScriptedFetcher::new(
            vec![fetched("text/plain", Vec::new())],
            vec![fetched("text/plain", b"just some notes".to_vec())],
        );

        let error = import_url_into(
            &env.db,
            &env.store,
            "https://example.test/notes.txt",
            &fetcher,
        )
        .expect_err("a text file must be rejected");

        assert_eq!(error.code, ErrorCode::PdfCorrupt);
        assert_eq!(error.code.as_str(), "E_PDF_CORRUPT");
        assert_eq!(env.counts(), (0, 0));
    }

    #[test]
    fn rejects_an_unrecognisable_page_with_validation() {
        let env = Env::new("url-not-a-paper");
        let fetcher = ScriptedFetcher::new(
            vec![fetched("text/html", Vec::new())],
            vec![fetched(
                "text/html",
                html("<html><head><title>A blog</title></head><body>hi</body></html>"),
            )],
        );

        let error = import_url_into(&env.db, &env.store, "https://example.test/blog", &fetcher)
            .expect_err("a blog is not a paper page");

        assert_eq!(error.code, ErrorCode::Validation);
        assert!(error.message.contains("not a paper page"));
        assert_eq!(env.counts(), (0, 0));
    }

    #[test]
    fn maps_url_failures_to_the_command_contract() {
        let not_pdf = CommandError::from(UrlError::NotPdf("not a pdf".to_string()));
        assert_eq!(not_pdf.code, ErrorCode::PdfCorrupt);
        assert_eq!(not_pdf.details, Some(serde_json::json!({ "field": "url" })));

        let validation = CommandError::from(UrlError::Validation("https only".to_string()));
        assert_eq!(validation.code, ErrorCode::Validation);

        let transport = CommandError::from(UrlError::Transport("timed out".to_string()));
        assert_eq!(transport.code, ErrorCode::MetadataUpstream);

        let page = CommandError::from(UrlError::NotAPaperPage);
        assert_eq!(page.code, ErrorCode::Validation);
        assert!(page.message.contains("not a paper page"));
    }

    #[test]
    fn a_403_download_is_metadata_upstream_not_io() {
        let env = Env::new("url-403");
        let url = "https://dl.acm.org/doi/pdf/10.1145/568438.568455";
        let fetcher = ScriptedFetcher::new(
            vec![Ok(FetchedResponse {
                status: 403,
                content_type: Some("text/html".to_string()),
                url: url.to_string(),
                body: Vec::new(),
            })],
            vec![Ok(FetchedResponse {
                status: 403,
                content_type: Some("text/html".to_string()),
                url: url.to_string(),
                body: html("<html><body>challenge</body></html>"),
            })],
        );

        let error = import_url_into(&env.db, &env.store, url, &fetcher)
            .expect_err("a refused download must fail the import");

        assert_eq!(error.code, ErrorCode::MetadataUpstream);
        assert_eq!(error.code.as_str(), "E_METADATA_UPSTREAM");
        assert!(error.message.contains(url), "got: {}", error.message);
        assert!(error.message.contains("403"), "got: {}", error.message);
        assert_eq!(env.counts(), (0, 0));
    }

    #[test]
    fn a_404_download_still_maps_to_not_found() {
        let env = Env::new("url-404");
        let url = "https://example.test/missing.pdf";
        let fetcher = ScriptedFetcher::new(
            vec![Ok(FetchedResponse {
                status: 404,
                content_type: Some("text/html".to_string()),
                url: url.to_string(),
                body: Vec::new(),
            })],
            vec![Ok(FetchedResponse {
                status: 404,
                content_type: Some("text/html".to_string()),
                url: url.to_string(),
                body: Vec::new(),
            })],
        );

        let error = import_url_into(&env.db, &env.store, url, &fetcher)
            .expect_err("a missing page must fail the import");

        assert_eq!(error.code, ErrorCode::NotFound);
        assert_eq!(error.code.as_str(), "E_NOT_FOUND");
        assert_eq!(env.counts(), (0, 0));
    }

    #[test]
    fn derives_a_title_from_the_url_path() {
        let cases = [
            ("https://example.test/files/attention.pdf", "attention"),
            ("https://example.test/files/attention.pdf?x=1", "attention"),
            ("https://example.test", "example.test"),
            ("https://example.test/", "example.test"),
        ];

        for (url, expected) in cases {
            assert_eq!(title_from_url(url), expected, "url {url}");
        }
    }
}
