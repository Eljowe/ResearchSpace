//! DOI and arXiv metadata lookup, and importing a looked-up record.
//!
//! `lookup_metadata` is a thin adapter: it validates the identifier pair, moves
//! the blocking HTTP work onto Tauri's blocking pool, and maps the module error
//! to the command contract. The renderer receives
//! `{ csl: <CSL-JSON>, source: "crossref" | "arxiv" }`.
//!
//! `import_metadata` records that CSL as a metadata-only source (no PDF) through
//! the same insert path as a landing-page import. It validates the record and
//! the identifiers again, and an existing DOI comes back as `duplicate` with the
//! stored source id rather than an error or a second row.

use serde_json::{json, Value};

use crate::commands::import::ImportResult;
use crate::commands::import_queue::{existing_doi_source, insert_metadata_only_source_value};
use crate::db::Db;
use crate::error::CommandError;
use crate::metadata::{
    self, convert, MetadataError, MetadataLookup, MetadataRequest, ReqwestFetcher, RetryPolicy,
};

/// Largest CSL record accepted by `import_metadata`; a lookup record is a few KB.
const MAX_CSL_BYTES: usize = 64 * 1024;
/// Longest title accepted; keeps a stray blob out of the list and the FTS index.
const MAX_TITLE_CHARS: usize = 1024;
/// Longest identifier accepted before the shape checks run.
const MAX_IDENTIFIER_CHARS: usize = 2048;

/// Looks up one DOI or one arXiv id.
///
/// Exactly one argument must be present; anything else is `E_VALIDATION`.
#[tauri::command]
pub async fn lookup_metadata(
    doi: Option<String>,
    arxiv_id: Option<String>,
) -> Result<MetadataLookup, CommandError> {
    let request = MetadataRequest::from_args(doi, arxiv_id).map_err(CommandError::from)?;

    tauri::async_runtime::spawn_blocking(move || {
        let fetcher = ReqwestFetcher::new().map_err(CommandError::from)?;
        metadata::lookup(&request, &fetcher, RetryPolicy::default()).map_err(CommandError::from)
    })
    .await
    .map_err(|error| CommandError::internal(format!("The metadata lookup task failed: {error}")))?
}

/// Imports one looked-up record as a source row without a PDF.
///
/// The arguments repeat what the lookup used, so a typo cannot import an
/// unrelated record: a DOI must look like `10.xxxx/...` and an arXiv id must
/// match the accepted shapes before anything is written.
#[tauri::command]
pub fn import_metadata(
    db: tauri::State<'_, Db>,
    csl: Value,
    doi: Option<String>,
    arxiv_id: Option<String>,
) -> Result<ImportResult, CommandError> {
    import_metadata_into(db.inner(), &csl, doi.as_deref(), arxiv_id.as_deref())
}

/// The command body, testable with a temp database.
pub(crate) fn import_metadata_into(
    db: &Db,
    csl: &Value,
    doi: Option<&str>,
    arxiv_id: Option<&str>,
) -> Result<ImportResult, CommandError> {
    validate_import_csl(csl)?;

    let doi = doi
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(convert::normalize_doi);
    if let Some(doi) = doi.as_deref() {
        if doi.chars().count() > MAX_IDENTIFIER_CHARS {
            return Err(validation_field(
                "doi",
                "The DOI is longer than 2048 characters.",
            ));
        }
        if !is_doi_shaped(doi) {
            return Err(validation_field(
                "doi",
                "A DOI must look like 10.1000/xyz123.",
            ));
        }
    }

    let arxiv_id = match arxiv_id.map(str::trim).filter(|value| !value.is_empty()) {
        None => None,
        Some(raw) if raw.chars().count() > MAX_IDENTIFIER_CHARS => {
            return Err(validation_field(
                "arxivId",
                "The arXiv id is longer than 2048 characters.",
            ));
        }
        Some(raw) => Some(
            metadata::validate_arxiv_id(raw)
                .map_err(|error| validation_field("arxivId", &error.to_string()))?,
        ),
    };

    // The CSL record also carries the DOI; when the caller supplied only the
    // record, that is the identifier the duplicate check uses.
    let doi = doi.or_else(|| {
        csl.get("DOI")
            .and_then(Value::as_str)
            .map(convert::normalize_doi)
            .filter(|value| !value.is_empty())
    });

    if let Some(doi) = doi.as_deref() {
        if let Some(existing) = existing_doi_source(db, doi)? {
            return Ok(ImportResult::Duplicate {
                source_id: existing,
            });
        }
    }

    let source_id = insert_metadata_only_source_value(db, csl, arxiv_id.as_deref())?;
    Ok(ImportResult::Imported {
        source_id,
        warning: None,
    })
}

fn validation_field(field: &str, message: &str) -> CommandError {
    CommandError::validation(message).with_details(json!({ "field": field }))
}

/// Rejects a CSL record the insert path cannot store, before any row is written.
///
/// The full CSL validation runs again inside `update_source_metadata`, which
/// owns the derived columns; this pass covers the record's size and the one
/// field every row needs to be listed.
fn validate_import_csl(csl: &Value) -> Result<(), CommandError> {
    let object = csl
        .as_object()
        .ok_or_else(|| validation_field("csl", "CSL metadata must be a JSON object."))?;

    let title = object
        .get("title")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    if title.is_empty() {
        return Err(validation_field("title", "A title is required."));
    }
    if title.chars().count() > MAX_TITLE_CHARS {
        return Err(validation_field(
            "title",
            "The title is longer than 1024 characters.",
        ));
    }

    let serialised = serde_json::to_string(csl).map_err(|error| {
        validation_field("csl", &format!("The CSL record could not be read: {error}"))
    })?;
    if serialised.len() > MAX_CSL_BYTES {
        return Err(validation_field(
            "csl",
            "The CSL record is larger than 64 KB.",
        ));
    }

    Ok(())
}

/// `10.` followed by a 4-9 digit registrant, a `/`, and a non-empty suffix.
fn is_doi_shaped(doi: &str) -> bool {
    let Some((prefix, suffix)) = doi.split_once('/') else {
        return false;
    };
    let Some(registrant) = prefix.strip_prefix("10.") else {
        return false;
    };

    (4..=9).contains(&registrant.len())
        && registrant.bytes().all(|byte| byte.is_ascii_digit())
        && !suffix.trim().is_empty()
        && !suffix.chars().any(char::is_whitespace)
}

impl From<MetadataError> for CommandError {
    fn from(error: MetadataError) -> Self {
        match error {
            MetadataError::Validation(message) => CommandError::validation(message),
            MetadataError::Upstream(message) => CommandError::metadata_upstream(message),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::sources_list::{self, SortOrder, SourceSort};
    use crate::error::ErrorCode;
    use crate::testing::TempDir;

    fn csl() -> Value {
        json!({
            "id": "10.5555/attention",
            "type": "article-journal",
            "title": "Attention Is All You Need",
            "author": [{ "family": "Vaswani", "given": "Ashish" }],
            "issued": { "date-parts": [[2017]] },
            "container-title": "NeurIPS",
            "DOI": "10.5555/attention"
        })
    }

    struct Env {
        _temp: TempDir,
        db: Db,
    }

    impl Env {
        fn new(prefix: &str) -> Self {
            let temp = TempDir::new(prefix);
            let db =
                Db::open(temp.join(crate::db::DB_FILE_NAME)).expect("the database should open");
            Self { _temp: temp, db }
        }

        fn count(&self, sql: &str) -> i64 {
            self.db
                .with_connection(|connection| {
                    Ok(connection.query_row(sql, [], |row| row.get::<_, i64>(0))?)
                })
                .expect("the count should be readable")
        }

        fn sources(&self) -> Vec<sources_list::SourceListRow> {
            self.db
                .with_connection(|connection| {
                    Ok(sources_list::list_sources(
                        connection,
                        SourceSort::Added,
                        SortOrder::Desc,
                        None,
                        None,
                        None,
                        None,
                    ))
                })
                .expect("the connection should be available")
                .expect("the library list should read")
        }

        fn arxiv_id(&self, source_id: &str) -> Option<String> {
            self.db
                .with_connection(|connection| {
                    Ok(connection.query_row(
                        "SELECT arxiv_id FROM sources WHERE id = ?1",
                        [source_id],
                        |row| row.get(0),
                    )?)
                })
                .expect("the source row should be readable")
        }
    }

    #[test]
    fn imports_once_then_reports_the_existing_doi_as_a_duplicate() {
        let env = Env::new("import-metadata-duplicate");

        let first = import_metadata_into(&env.db, &csl(), Some("10.5555/ATTENTION"), None)
            .expect("the first import should succeed");
        let ImportResult::Imported { source_id, warning } = first else {
            panic!("expected an import, got {first:?}");
        };
        assert_eq!(warning, None);
        assert_eq!(env.count("SELECT COUNT(*) FROM sources"), 1);
        assert_eq!(env.count("SELECT COUNT(*) FROM source_files"), 0);

        // A resolver-prefixed, differently-cased spelling still matches.
        let second = import_metadata_into(
            &env.db,
            &csl(),
            Some("https://doi.org/10.5555/Attention"),
            None,
        )
        .expect("the second import should report the duplicate");
        assert_eq!(
            second,
            ImportResult::Duplicate {
                source_id: source_id.clone()
            }
        );
        assert_eq!(env.count("SELECT COUNT(*) FROM sources"), 1);
    }

    #[test]
    fn rejects_an_invalid_csl_or_identifier_without_writing_a_row() {
        let env = Env::new("import-metadata-invalid");

        let missing_title = import_metadata_into(
            &env.db,
            &json!({ "type": "article-journal", "title": "   " }),
            None,
            None,
        )
        .expect_err("a record without a title must be rejected");
        assert_eq!(missing_title.code, ErrorCode::Validation);
        assert_eq!(missing_title.details, Some(json!({ "field": "title" })));

        let not_an_object = import_metadata_into(&env.db, &json!("10.5555/attention"), None, None)
            .expect_err("a non-object record must be rejected");
        assert_eq!(not_an_object.code, ErrorCode::Validation);
        assert_eq!(not_an_object.details, Some(json!({ "field": "csl" })));

        let bad_doi = import_metadata_into(&env.db, &csl(), Some("10.1/x"), None)
            .expect_err("a DOI without a registrant prefix must be rejected");
        assert_eq!(bad_doi.code, ErrorCode::Validation);
        assert_eq!(bad_doi.details, Some(json!({ "field": "doi" })));

        let bad_arxiv = import_metadata_into(&env.db, &csl(), None, Some("1706.037"))
            .expect_err("a malformed arXiv id must be rejected");
        assert_eq!(bad_arxiv.code, ErrorCode::Validation);
        assert_eq!(bad_arxiv.details, Some(json!({ "field": "arxivId" })));

        let unknown_type = import_metadata_into(
            &env.db,
            &json!({ "type": "hologram", "title": "Unsupported" }),
            None,
            None,
        )
        .expect_err("an unsupported CSL type must be rejected");
        assert_eq!(unknown_type.code, ErrorCode::Validation);
        assert_eq!(unknown_type.details, Some(json!({ "field": "type" })));

        assert_eq!(
            env.count("SELECT COUNT(*) FROM sources"),
            0,
            "a rejected import must leave no placeholder behind"
        );
    }

    #[test]
    fn a_metadata_only_source_lists_in_the_library() {
        let env = Env::new("import-metadata-list");
        let ImportResult::Imported { source_id, .. } =
            import_metadata_into(&env.db, &csl(), None, None).expect("the import should succeed")
        else {
            panic!("expected an import");
        };

        let rows = env.sources();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, source_id);
        assert_eq!(rows[0].title, "Attention Is All You Need");
        assert!(!rows[0].metadata_incomplete);
        assert_eq!(env.count("SELECT COUNT(*) FROM source_files"), 0);
    }

    #[test]
    fn records_a_valid_arxiv_id_on_the_new_row() {
        let env = Env::new("import-metadata-arxiv");
        let ImportResult::Imported { source_id, .. } =
            import_metadata_into(&env.db, &csl(), None, Some("1706.03762v7"))
                .expect("the arXiv import should succeed")
        else {
            panic!("expected an import");
        };

        assert_eq!(env.arxiv_id(&source_id).as_deref(), Some("1706.03762v7"));
    }

    #[test]
    fn accepts_only_doi_shapes_with_a_registrant_prefix() {
        let cases = [
            ("10.1000/x", true),
            ("10.5555/ATTENTION", true),
            ("10.1371/journal.pone.0026780", true),
            ("10.123456789/x", true),
            ("10.1/x", false),
            ("10.123/x", false),
            ("10.1234567890/x", false),
            ("11.1000/x", false),
            ("10.1000/", false),
            ("10.1000/two words", false),
            ("not-a-doi", false),
        ];

        for (doi, expected) in cases {
            assert_eq!(is_doi_shaped(doi), expected, "doi {doi:?}");
        }
    }

    #[test]
    fn maps_validation_errors_to_the_validation_code() {
        let error = CommandError::from(MetadataError::Validation("bad id".into()));
        assert_eq!(error.code, ErrorCode::Validation);
    }

    #[test]
    fn maps_provider_failures_to_the_metadata_upstream_code() {
        let error = CommandError::from(MetadataError::Upstream("HTTP 429".into()));
        assert_eq!(error.code, ErrorCode::MetadataUpstream);
        assert_eq!(error.code.as_str(), "E_METADATA_UPSTREAM");
        assert_eq!(error.message, "HTTP 429");
    }
}
