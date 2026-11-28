//! Metadata lookup against Crossref and arXiv.
//!
//! The command layer (`commands::metadata`) validates the user's DOI/arXiv id
//! and hands a [`MetadataRequest`] to [`lookup`]. Every source maps into the
//! same [`CslItem`] shape (`docs/EXPORT.md` section 1), so the caller only has
//! to know which record to store, not how the provider spells its fields.
//!
//! Network access lives behind [`HttpFetcher`]; tests drive the parser and the
//! retry loop with recorded fixtures and scripted responses.

pub mod arxiv;
pub mod client;
pub mod convert;
pub mod crossref;
pub mod url;

use serde::Serialize;
use thiserror::Error;

pub use client::{HttpFetcher, ReqwestFetcher, RetryPolicy};
pub use convert::{CslDate, CslItem, CslName};

/// Which provider answered the lookup. Serialises as `"crossref"`/`"arxiv"`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MetadataSource {
    Crossref,
    Arxiv,
}

/// The command result: the CSL record plus the provider that produced it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct MetadataLookup {
    pub csl: CslItem,
    pub source: MetadataSource,
}

/// Failures below the command layer.
#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum MetadataError {
    /// The caller supplied neither identifier, both, or a malformed arXiv id.
    #[error("{0}")]
    Validation(String),
    /// The provider failed, returned a non-2xx status, or sent an unusable body.
    #[error("{0}")]
    Upstream(String),
}

/// One validated lookup, exactly one of DOI or arXiv id.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MetadataRequest {
    Doi(String),
    Arxiv(String),
}

impl MetadataRequest {
    /// Validates the command arguments: exactly one non-empty identifier.
    ///
    /// DOIs are lowercased and have resolver prefixes removed; arXiv ids are
    /// checked against the two accepted identifier shapes before any request.
    pub fn from_args(doi: Option<String>, arxiv_id: Option<String>) -> Result<Self, MetadataError> {
        let doi = doi
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());
        let arxiv_id = arxiv_id
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty());

        match (doi, arxiv_id) {
            (Some(doi), None) => Ok(Self::Doi(convert::normalize_doi(doi))),
            (None, Some(arxiv_id)) => Ok(Self::Arxiv(validate_arxiv_id(arxiv_id)?)),
            (Some(_), Some(_)) => Err(MetadataError::Validation(
                "Provide either a DOI or an arXiv id, not both.".to_string(),
            )),
            (None, None) => Err(MetadataError::Validation(
                "Provide a DOI or an arXiv id.".to_string(),
            )),
        }
    }
}

/// Runs one lookup through `fetcher`, applying the retry policy per request.
pub fn lookup(
    request: &MetadataRequest,
    fetcher: &dyn HttpFetcher,
    policy: RetryPolicy,
) -> Result<MetadataLookup, MetadataError> {
    match request {
        MetadataRequest::Doi(doi) => {
            let url = crossref::work_url(doi);
            let response =
                client::fetch_with_retry(fetcher, &url, &[("Accept", "application/json")], policy)?;
            require_success("Crossref", response.status)?;
            let csl = crossref::parse_work(&response.body, doi)?;
            Ok(MetadataLookup {
                csl,
                source: MetadataSource::Crossref,
            })
        }
        MetadataRequest::Arxiv(arxiv_id) => {
            let url = arxiv::query_url(arxiv_id);
            let response = client::fetch_with_retry(
                fetcher,
                &url,
                &[("Accept", "application/atom+xml")],
                policy,
            )?;
            require_success("arXiv", response.status)?;
            let csl = arxiv::parse_feed(&response.body, arxiv_id)?;
            Ok(MetadataLookup {
                csl,
                source: MetadataSource::Arxiv,
            })
        }
    }
}

/// Accepts the two arXiv id shapes from `TASKS.md` M1-01:
/// `^\d{4}\.\d{4,5}(v\d+)?$` and `^[a-z-]+/\d{7}$`.
pub fn validate_arxiv_id(raw: &str) -> Result<String, MetadataError> {
    let arxiv_id = raw.trim();
    if is_new_style_arxiv_id(arxiv_id) || is_old_style_arxiv_id(arxiv_id) {
        Ok(arxiv_id.to_string())
    } else {
        Err(MetadataError::Validation(format!(
            "{arxiv_id:?} is not an arXiv id. Use a form such as 1706.03762 or hep-th/9901001."
        )))
    }
}

fn is_new_style_arxiv_id(arxiv_id: &str) -> bool {
    let Some((head, tail)) = arxiv_id.split_once('.') else {
        return false;
    };
    if head.len() != 4 || !head.bytes().all(|byte| byte.is_ascii_digit()) {
        return false;
    }

    let (number, version) = match tail.rsplit_once('v') {
        Some((number, version))
            if !version.is_empty() && version.bytes().all(|byte| byte.is_ascii_digit()) =>
        {
            (number, Some(version))
        }
        Some(_) => return false,
        None => (tail, None),
    };
    if version.is_some() && number.is_empty() {
        return false;
    }

    (number.len() == 4 || number.len() == 5) && number.bytes().all(|byte| byte.is_ascii_digit())
}

fn is_old_style_arxiv_id(arxiv_id: &str) -> bool {
    let Some((archive, number)) = arxiv_id.split_once('/') else {
        return false;
    };
    !archive.is_empty()
        && archive
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte == b'-')
        && number.len() == 7
        && number.bytes().all(|byte| byte.is_ascii_digit())
}

fn require_success(provider: &str, status: u16) -> Result<(), MetadataError> {
    if (200..300).contains(&status) {
        Ok(())
    } else {
        Err(MetadataError::Upstream(format!(
            "{provider} returned HTTP {status}"
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use client::{FetchFailure, FetchResponse};
    use std::path::Path;
    use std::sync::Mutex;

    fn fixture(name: &str) -> String {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../tests/fixtures/http")
            .join(name);
        std::fs::read_to_string(&path)
            .unwrap_or_else(|error| panic!("cannot read {}: {error}", path.display()))
    }

    struct StaticFetcher {
        status: u16,
        body: String,
        urls: Mutex<Vec<String>>,
    }

    impl StaticFetcher {
        fn new(status: u16, body: String) -> Self {
            Self {
                status,
                body,
                urls: Mutex::new(Vec::new()),
            }
        }

        fn urls(&self) -> Vec<String> {
            self.urls
                .lock()
                .expect("the URL log should be available")
                .clone()
        }
    }

    impl HttpFetcher for StaticFetcher {
        fn fetch(
            &self,
            url: &str,
            _headers: &[(&str, &str)],
        ) -> Result<FetchResponse, FetchFailure> {
            self.urls
                .lock()
                .expect("the URL log should be available")
                .push(url.to_string());
            Ok(FetchResponse {
                status: self.status,
                body: self.body.clone(),
            })
        }
    }

    #[test]
    fn rejects_neither_identifier_and_both_identifiers() {
        assert!(matches!(
            MetadataRequest::from_args(None, None),
            Err(MetadataError::Validation(_))
        ));
        assert!(matches!(
            MetadataRequest::from_args(Some("  ".into()), None),
            Err(MetadataError::Validation(_))
        ));
        assert!(matches!(
            MetadataRequest::from_args(
                Some("10.1038/nature14539".into()),
                Some("1706.03762".into())
            ),
            Err(MetadataError::Validation(_))
        ));
    }

    #[test]
    fn normalises_a_doi_before_the_request() {
        let request =
            MetadataRequest::from_args(Some("https://doi.org/10.1038/NATURE14539".into()), None)
                .expect("the DOI should validate");
        assert_eq!(request, MetadataRequest::Doi("10.1038/nature14539".into()));
    }

    #[test]
    fn accepts_the_two_arxiv_id_shapes() {
        let cases = ["1706.03762", "1706.03762v7", "2401.12345", "hep-th/9901001"];

        for arxiv_id in cases {
            assert!(
                MetadataRequest::from_args(None, Some(arxiv_id.into())).is_ok(),
                "accepted arXiv id {arxiv_id}"
            );
        }
    }

    #[test]
    fn rejects_malformed_arxiv_ids() {
        let cases = [
            "1706.037",
            "1706.037621",
            "170603762v1",
            "1706.03762v",
            "1706.03762V1",
            "1706.03762v1x",
            "hep-th/990100",
            "hep-th/99010011",
            "HEP-TH/9901001",
            "hep_th/9901001",
            "math.GT/0309136",
            "hep-th/9901001/extra",
        ];

        for arxiv_id in cases {
            assert!(
                MetadataRequest::from_args(None, Some(arxiv_id.into())).is_err(),
                "accepted malformed arXiv id {arxiv_id}"
            );
        }
    }

    #[test]
    fn looks_up_and_maps_a_crossref_doi() {
        let fetcher =
            StaticFetcher::new(200, fixture("crossref-10.1371-journal.pone.0026780.json"));
        let request = MetadataRequest::from_args(Some("10.1371/JOURNAL.PONE.0026780".into()), None)
            .expect("the DOI should validate");

        let lookup =
            lookup(&request, &fetcher, RetryPolicy::immediate()).expect("the fixture should parse");

        assert_eq!(lookup.source, MetadataSource::Crossref);
        assert_eq!(lookup.csl.item_type, "article-journal");
        assert_eq!(
            lookup.csl.title.as_deref(),
            Some("Identification of Human NK17/NK1 Cells")
        );
        assert_eq!(
            lookup.csl.issued.as_ref().and_then(CslDate::year),
            Some(2011)
        );
        assert_eq!(
            fetcher.urls(),
            vec!["https://api.crossref.org/works/10.1371/journal.pone.0026780".to_string()]
        );
    }

    #[test]
    fn looks_up_and_maps_an_arxiv_id() {
        let fetcher = StaticFetcher::new(200, fixture("arxiv-1706.03762.xml"));
        let request =
            MetadataRequest::from_args(None, Some("1706.03762".into())).expect("valid id");

        let lookup =
            lookup(&request, &fetcher, RetryPolicy::immediate()).expect("the fixture should parse");

        assert_eq!(lookup.source, MetadataSource::Arxiv);
        assert_eq!(lookup.csl.item_type, "article");
        assert_eq!(
            lookup.csl.title.as_deref(),
            Some("Attention Is All You Need")
        );
        assert_eq!(
            fetcher.urls(),
            vec!["https://export.arxiv.org/api/query?id_list=1706.03762".to_string()]
        );
    }

    #[test]
    fn rejects_a_non_2xx_provider_response() {
        let fetcher = StaticFetcher::new(404, String::new());
        let request = MetadataRequest::from_args(Some("10.1000/missing".into()), None)
            .expect("the DOI should validate");

        let error = lookup(&request, &fetcher, RetryPolicy::immediate())
            .expect_err("a 404 must fail the lookup");
        assert!(matches!(error, MetadataError::Upstream(message) if message.contains("404")));
    }

    #[test]
    fn serialises_the_result_as_csl_plus_source() {
        let lookup = MetadataLookup {
            csl: CslItem::new("10.1000/example", "article-journal"),
            source: MetadataSource::Crossref,
        };
        let serialised = serde_json::to_value(&lookup).expect("the result should serialise");

        assert_eq!(serialised["source"], "crossref");
        assert_eq!(serialised["csl"]["id"], "10.1000/example");
        assert_eq!(serialised["csl"]["type"], "article-journal");
    }
}
