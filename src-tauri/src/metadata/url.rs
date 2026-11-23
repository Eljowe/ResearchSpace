//! URL import: direct PDF links and HTML landing pages (TASKS M1-09).
//!
//! One URL resolves to one of three things:
//!
//! - a direct PDF, which the caller hands to the normal import pipeline;
//! - an HTML landing page whose `citation_*` tags name a PDF, which is fetched
//!   next and imported the same way;
//! - an HTML landing page with citation metadata but no PDF, which becomes a
//!   source row without a file (`metadata-only`).
//!
//! Network access lives behind [`UrlFetcher`], so every test drives recorded
//! responses and never touches the network. The production fetcher enforces the
//! 15 s request timeout, the five-redirect cap, and the streaming size cap; the
//! resolver repeats the size and magic-byte checks so a scripted fetcher cannot
//! slip past them either.
//!
//! Magic bytes decide what a response is. A response declared
//! `application/pdf` whose body does not start with `%PDF-` is reported as
//! corrupt rather than parsed, and a body that starts with `%PDF-` is accepted
//! whatever the server called it. Content types are compared on their media
//! type alone, so a parameterised value such as
//! `application/pdf;charset=UTF-8` is still recognised as a PDF.

use std::io::Read;
use std::time::Duration;

use thiserror::Error;

use super::client::USER_AGENT;
use super::convert::{
    collapse_whitespace, date_parts_from_iso, decode_xml_entities, normalize_doi,
    parse_person_name, CslDate, CslItem,
};

/// Largest PDF accepted from a URL; the 200 MB cap belongs to local files.
pub const MAX_PDF_BYTES: u64 = 25 * 1024 * 1024;

/// Largest HTML page accepted while looking for citation tags.
pub const MAX_HTML_BYTES: u64 = 5 * 1024 * 1024;

/// Redirects followed before a chain is treated as a failure.
pub const MAX_REDIRECTS: usize = 5;

/// Request timeout for one URL fetch.
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);

/// Failures below the command layer. Commands map these to `CommandError`.
#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum UrlError {
    /// The URL is empty, not https, or the page's PDF link is not https.
    #[error("{0}")]
    Validation(String),
    /// The server answered 404 or 410.
    #[error("{0}")]
    NotFound(String),
    /// The request failed, timed out, or returned another unusable status.
    #[error("{0}")]
    Transport(String),
    /// The response is larger than the URL import cap.
    #[error("{0}")]
    TooLarge(String),
    /// The bytes are not a PDF, or a declared PDF is unreadable.
    #[error("{0}")]
    NotPdf(String),
    /// An HTML page with no citation metadata and no DOI.
    #[error("That page is not a paper page. Use a direct PDF link, a DOI, or an arXiv id.")]
    NotAPaperPage,
}

/// One HTTP response as the resolver sees it. `url` is effective after redirects.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FetchedResponse {
    pub status: u16,
    pub content_type: Option<String>,
    pub url: String,
    pub body: Vec<u8>,
}

/// The injectable HTTP boundary. `max_bytes` is a hard read cap.
pub trait UrlFetcher: Send + Sync {
    /// Asks for headers only; the body is empty. Servers may refuse.
    fn head(&self, url: &str) -> Result<FetchedResponse, UrlError>;
    /// Reads the body, failing when it is larger than `max_bytes`.
    fn get(&self, url: &str, max_bytes: u64) -> Result<FetchedResponse, UrlError>;
}

/// What one URL turned out to be.
#[derive(Debug, Clone, PartialEq)]
pub struct UrlResolution {
    /// The URL that served the file or page, after redirects.
    pub resolved_url: String,
    /// PDF bytes, when the URL (or its `citation_pdf_url`) was a PDF.
    pub pdf: Option<Vec<u8>>,
    /// Citation metadata from a landing page.
    pub metadata: Option<CslItem>,
}

/// The `citation_*` tags of one page, in CSL-ready form.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CitationMeta {
    pub title: Option<String>,
    pub authors: Vec<String>,
    pub doi: Option<String>,
    pub pdf_url: Option<String>,
    pub issued: Option<CslDate>,
    pub container: Option<String>,
    pub volume: Option<String>,
    pub issue: Option<String>,
    pub first_page: Option<String>,
    pub last_page: Option<String>,
    /// True when the page carried at least one `citation_*` tag, even an
    /// empty one; this separates a paper page from a random HTML page.
    pub has_citation_tags: bool,
}

/// Production fetcher: blocking `reqwest` with rustls.
///
/// Construction is cheap; the command builds one per import.
pub struct ReqwestUrlFetcher {
    client: reqwest::blocking::Client,
}

impl ReqwestUrlFetcher {
    pub fn new() -> Result<Self, UrlError> {
        let client = reqwest::blocking::Client::builder()
            .timeout(REQUEST_TIMEOUT)
            .redirect(reqwest::redirect::Policy::limited(MAX_REDIRECTS))
            .user_agent(USER_AGENT)
            .build()
            .map_err(|error| {
                UrlError::Transport(format!("cannot create the HTTP client: {error}"))
            })?;
        Ok(Self { client })
    }
}

impl UrlFetcher for ReqwestUrlFetcher {
    fn head(&self, url: &str) -> Result<FetchedResponse, UrlError> {
        let response = self
            .client
            .head(url)
            .header(
                reqwest::header::ACCEPT,
                "application/pdf,text/html;q=0.9,*/*;q=0.5",
            )
            .send()
            .map_err(|error| transport_error(url, &error))?;

        Ok(FetchedResponse {
            status: response.status().as_u16(),
            content_type: content_type_of(response.headers()),
            url: response.url().as_str().to_string(),
            body: Vec::new(),
        })
    }

    fn get(&self, url: &str, max_bytes: u64) -> Result<FetchedResponse, UrlError> {
        let response = self
            .client
            .get(url)
            .header(
                reqwest::header::ACCEPT,
                "application/pdf,text/html;q=0.9,*/*;q=0.5",
            )
            .send()
            .map_err(|error| transport_error(url, &error))?;

        let status = response.status().as_u16();
        let content_type = content_type_of(response.headers());
        let effective_url = response.url().as_str().to_string();

        // Read one byte past the cap so an oversized body is detectable without
        // ever holding more than the cap plus one byte.
        let mut body = Vec::new();
        response
            .take(max_bytes.saturating_add(1))
            .read_to_end(&mut body)
            .map_err(|error| {
                UrlError::Transport(format!("the download from {url} failed: {error}"))
            })?;

        if body.len() as u64 > max_bytes {
            return Err(too_large(url, max_bytes));
        }

        Ok(FetchedResponse {
            status,
            content_type,
            url: effective_url,
            body,
        })
    }
}

fn transport_error(url: &str, error: &reqwest::Error) -> UrlError {
    if error.is_timeout() {
        UrlError::Transport(format!(
            "{url} took longer than {} seconds to answer.",
            REQUEST_TIMEOUT.as_secs()
        ))
    } else if error.is_redirect() {
        UrlError::Transport(format!("{url} redirected more than {MAX_REDIRECTS} times."))
    } else {
        UrlError::Transport(format!("Could not download {url}: {error}"))
    }
}

fn content_type_of(headers: &reqwest::header::HeaderMap) -> Option<String> {
    headers
        .get(reqwest::header::CONTENT_TYPE)?
        .to_str()
        .ok()
        .map(|value| {
            value
                .split(';')
                .next()
                .unwrap_or(value)
                .trim()
                .to_ascii_lowercase()
        })
}

fn too_large(url: &str, max_bytes: u64) -> UrlError {
    let megabytes = max_bytes / (1024 * 1024);
    UrlError::TooLarge(format!(
        "The file at {url} is larger than the {megabytes} MB URL import limit."
    ))
}

/// Resolves one URL into PDF bytes, citation metadata, or a typed failure.
pub fn resolve_url(input: &str, fetcher: &dyn UrlFetcher) -> Result<UrlResolution, UrlError> {
    let url = validate_url(input)?;

    let hint = match fetcher.head(&url) {
        Ok(response) if is_success(response.status) => response.content_type,
        // HEAD is only a hint: many servers reject it, and the GET decides.
        _ => None,
    };

    if hint.as_deref().is_some_and(is_pdf_type) {
        return pdf_resolution(&url, fetcher);
    }

    if hint.as_deref().is_some_and(is_html_type) {
        return landing_page(fetch_html(&url, fetcher)?, fetcher);
    }

    // No usable content type: fetch once and sniff the bytes.
    let fetched = fetcher.get(&url, MAX_PDF_BYTES)?;
    require_success(&fetched)?;
    ensure_cap(&fetched.body, MAX_PDF_BYTES, &fetched.url)?;

    if has_pdf_magic(&fetched.body) {
        return Ok(UrlResolution {
            resolved_url: fetched.url,
            pdf: Some(fetched.body),
            metadata: None,
        });
    }

    if fetched.content_type.as_deref().is_some_and(is_html_type) || looks_like_html(&fetched.body) {
        ensure_cap(&fetched.body, MAX_HTML_BYTES, &fetched.url)?;
        return landing_page(fetched, fetcher);
    }

    Err(UrlError::NotPdf(format!(
        "{url} did not return a PDF. Download the file and import it instead."
    )))
}

/// Accepts only absolute `https://` URLs with a host.
pub fn validate_url(input: &str) -> Result<String, UrlError> {
    let url = input.trim();
    if url.is_empty() {
        return Err(UrlError::Validation("Enter an https:// URL.".to_string()));
    }
    if url.chars().any(char::is_whitespace) {
        return Err(UrlError::Validation(
            "The URL must not contain spaces.".to_string(),
        ));
    }
    if !url
        .get(.."https://".len())
        .is_some_and(|head| head.eq_ignore_ascii_case("https://"))
    {
        return Err(UrlError::Validation(
            "Only https:// URLs can be imported.".to_string(),
        ));
    }

    let authority = url["https://".len()..]
        .split(['/', '?', '#'])
        .next()
        .unwrap_or("");
    if authority.is_empty() {
        return Err(UrlError::Validation(
            "Enter an https:// URL with a host name.".to_string(),
        ));
    }

    Ok(url.to_string())
}

/// Reads the citation metadata of an HTML page.
///
/// Recognises the Scholar tag set (`citation_title`, `citation_author`,
/// `citation_doi`, `citation_pdf_url`, `citation_publication_date`,
/// `citation_journal_title`, `citation_volume`, `citation_issue`,
/// `citation_firstpage`, `citation_lastpage`) and falls back to `<title>`.
pub fn extract_citation_meta(html: &str) -> CitationMeta {
    let mut meta = CitationMeta::default();

    for (name, content) in meta_tags(html) {
        let Some(key) = name.strip_prefix("citation_") else {
            continue;
        };
        meta.has_citation_tags = true;
        let value = clean_text(&content);
        if value.is_empty() {
            continue;
        }

        match key {
            "title" => meta.title = Some(value),
            "author" => meta.authors.push(value),
            "doi" => meta.doi = Some(normalize_doi(&value)),
            "pdf_url" => meta.pdf_url = Some(value),
            "publication_date" | "date" => {
                if meta.issued.is_none() {
                    meta.issued = scholar_date(&value);
                }
            }
            "journal_title" => meta.container = Some(value),
            "volume" => meta.volume = Some(value),
            "issue" => meta.issue = Some(value),
            "firstpage" => meta.first_page = Some(value),
            "lastpage" => meta.last_page = Some(value),
            _ => {}
        }
    }

    if meta.title.is_none() {
        meta.title = document_title(html);
    }

    meta
}

/// Turns page metadata into a CSL record, or `None` when there is nothing to
/// describe. The caller overwrites `id` with the new source id.
pub fn citation_csl(meta: &CitationMeta, page_url: &str) -> Option<CslItem> {
    let title = meta
        .title
        .clone()
        .or_else(|| meta.doi.clone())
        .or_else(|| Some(page_url.to_string()))
        .filter(|title| !title.trim().is_empty())?;

    let item_type = if meta.doi.is_some() {
        "article-journal"
    } else {
        "webpage"
    };
    let id = meta.doi.clone().unwrap_or_else(|| page_url.to_string());
    let mut csl = CslItem::new(id, item_type);
    csl.title = Some(title);
    csl.doi = meta.doi.clone();
    csl.url = Some(page_url.to_string());
    csl.container_title = meta.container.clone();
    csl.volume = meta.volume.clone();
    csl.issue = meta.issue.clone();
    csl.issued = meta.issued.clone();

    if !meta.authors.is_empty() {
        csl.author = Some(
            meta.authors
                .iter()
                .map(|author| parse_person_name(author))
                .collect(),
        );
    }

    match (&meta.first_page, &meta.last_page) {
        (Some(first), Some(last)) if first != last => csl.page = Some(format!("{first}-{last}")),
        (Some(first), _) => csl.page = Some(first.clone()),
        _ => {}
    }

    Some(csl)
}

fn pdf_resolution(url: &str, fetcher: &dyn UrlFetcher) -> Result<UrlResolution, UrlError> {
    let fetched = fetch_pdf(url, fetcher)?;
    Ok(UrlResolution {
        resolved_url: fetched.url,
        pdf: Some(fetched.body),
        metadata: None,
    })
}

fn fetch_pdf(url: &str, fetcher: &dyn UrlFetcher) -> Result<FetchedResponse, UrlError> {
    let fetched = fetcher.get(url, MAX_PDF_BYTES)?;
    require_success(&fetched)?;
    ensure_cap(&fetched.body, MAX_PDF_BYTES, &fetched.url)?;

    if fetched.body.is_empty() {
        return Err(UrlError::NotPdf(format!("{url} returned an empty file.")));
    }

    if !has_pdf_magic(&fetched.body) {
        if fetched.content_type.as_deref().is_some_and(is_pdf_type) {
            return Err(UrlError::NotPdf(format!(
                "{url} declared a PDF but the bytes are not readable. Download the file and import it instead."
            )));
        }
        return Err(UrlError::NotPdf(format!(
            "{url} did not return a PDF. Download the file and import it instead."
        )));
    }

    Ok(fetched)
}

fn fetch_html(url: &str, fetcher: &dyn UrlFetcher) -> Result<FetchedResponse, UrlError> {
    let fetched = fetcher.get(url, MAX_HTML_BYTES)?;
    require_success(&fetched)?;
    ensure_cap(&fetched.body, MAX_HTML_BYTES, &fetched.url)?;
    Ok(fetched)
}

fn landing_page(
    fetched: FetchedResponse,
    fetcher: &dyn UrlFetcher,
) -> Result<UrlResolution, UrlError> {
    let html = String::from_utf8_lossy(&fetched.body).into_owned();
    let meta = extract_citation_meta(&html);

    if let Some(pdf_url) = meta.pdf_url.clone() {
        let absolute = absolute_url(&fetched.url, &pdf_url)?;
        let pdf = fetch_pdf(&absolute, fetcher)?;
        return Ok(UrlResolution {
            resolved_url: pdf.url,
            pdf: Some(pdf.body),
            metadata: citation_csl(&meta, &fetched.url),
        });
    }

    if !meta.has_citation_tags && meta.doi.is_none() {
        return Err(UrlError::NotAPaperPage);
    }

    match citation_csl(&meta, &fetched.url) {
        Some(csl) => Ok(UrlResolution {
            resolved_url: fetched.url,
            pdf: None,
            metadata: Some(csl),
        }),
        None => Err(UrlError::NotAPaperPage),
    }
}

fn require_success(fetched: &FetchedResponse) -> Result<(), UrlError> {
    if is_success(fetched.status) {
        return Ok(());
    }
    if fetched.status == 404 || fetched.status == 410 {
        return Err(UrlError::NotFound(format!(
            "{} returned HTTP {}.",
            fetched.url, fetched.status
        )));
    }
    if fetched.status == 401 || fetched.status == 403 {
        return Err(UrlError::Transport(format!(
            "{} returned HTTP {}. The site refused the request, so open the page in a browser and import the saved file.",
            fetched.url, fetched.status
        )));
    }
    if fetched.status == 429 {
        return Err(UrlError::Transport(format!(
            "{} returned HTTP 429. The site is rate limiting requests, so try again later.",
            fetched.url
        )));
    }
    Err(UrlError::Transport(format!(
        "{} returned HTTP {}.",
        fetched.url, fetched.status
    )))
}

fn is_success(status: u16) -> bool {
    (200..300).contains(&status)
}

/// The media type of a `Content-Type` value, without its parameters
/// (`application/pdf;charset=UTF-8` becomes `application/pdf`).
fn media_type(content_type: &str) -> &str {
    content_type.split(';').next().unwrap_or("").trim()
}

fn is_pdf_type(content_type: &str) -> bool {
    let media_type = media_type(content_type);
    media_type.eq_ignore_ascii_case("application/pdf")
        || media_type.eq_ignore_ascii_case("application/x-pdf")
}

fn is_html_type(content_type: &str) -> bool {
    let media_type = media_type(content_type);
    media_type.eq_ignore_ascii_case("text/html")
        || media_type.eq_ignore_ascii_case("application/xhtml+xml")
}

fn has_pdf_magic(body: &[u8]) -> bool {
    body.starts_with(b"%PDF-")
}

fn looks_like_html(body: &[u8]) -> bool {
    const HEAD_BYTES: usize = 512;
    let head = String::from_utf8_lossy(&body[..body.len().min(HEAD_BYTES)]).to_ascii_lowercase();
    let head = head
        .trim_start_matches(|character: char| character.is_whitespace() || character == '\u{feff}');
    head.starts_with("<!doctype html") || head.starts_with("<html") || head.contains("<html")
}

fn ensure_cap(body: &[u8], max_bytes: u64, url: &str) -> Result<(), UrlError> {
    if body.len() as u64 > max_bytes {
        return Err(too_large(url, max_bytes));
    }
    Ok(())
}

/// Resolves a landing page's possibly relative `citation_pdf_url`.
///
/// Only https results are accepted; anything else is a validation failure
/// rather than a silent downgrade.
pub fn absolute_url(base: &str, reference: &str) -> Result<String, UrlError> {
    let reference = reference.trim();
    if reference.is_empty() {
        return Err(UrlError::Validation(
            "The page's PDF link is empty.".to_string(),
        ));
    }

    let lowered = reference.to_ascii_lowercase();
    if lowered.starts_with("https://") {
        return Ok(reference.to_string());
    }
    if lowered.starts_with("http://") {
        return Err(UrlError::Validation(
            "The page's PDF link is not an https:// URL.".to_string(),
        ));
    }
    if let Some(rest) = reference.strip_prefix("//") {
        return Ok(format!("https://{rest}"));
    }

    let after_scheme = base
        .strip_prefix("https://")
        .ok_or_else(|| UrlError::Validation("Only https:// URLs can be imported.".to_string()))?;
    let (authority, path) = match after_scheme.find('/') {
        Some(index) => (&after_scheme[..index], &after_scheme[index..]),
        None => (after_scheme, "/"),
    };

    if authority.is_empty() {
        return Err(UrlError::Validation(
            "The page URL has no host name.".to_string(),
        ));
    }

    if reference.starts_with('/') {
        return Ok(format!("https://{authority}{reference}"));
    }

    let directory = match path.rfind('/') {
        Some(index) => &path[..=index],
        None => "/",
    };
    Ok(format!("https://{authority}{directory}{reference}"))
}

/// Every `<meta …>` tag on the page as `(lowercased name, content)`.
fn meta_tags(html: &str) -> Vec<(String, String)> {
    let lowered = html.to_ascii_lowercase();
    let mut tags = Vec::new();
    let mut offset = 0;

    while let Some(found) = lowered[offset..].find("<meta") {
        let start = offset + found;
        let after_name = &lowered[start + "<meta".len()..];
        let is_boundary = after_name
            .chars()
            .next()
            .is_none_or(|next| next.is_ascii_whitespace() || next == '/' || next == '>');
        if !is_boundary {
            offset = start + "<meta".len();
            continue;
        }

        let Some(end_found) = html[start..].find('>') else {
            break;
        };
        let end = start + end_found;
        if let Some((name, content)) = meta_tag_attributes(&html[start..end]) {
            tags.push((name, content));
        }
        offset = end + 1;
    }

    tags
}

fn meta_tag_attributes(tag: &str) -> Option<(String, String)> {
    let attributes = attributes(tag);
    let name = attributes
        .iter()
        .find(|(key, _)| key == "name")
        .map(|(_, value)| value.to_ascii_lowercase())?;
    let content = attributes
        .iter()
        .find(|(key, _)| key == "content")
        .map(|(_, value)| value.clone())?;
    Some((name, content))
}

/// Parses the attributes of one tag into `(lowercased name, value)` pairs.
fn attributes(tag: &str) -> Vec<(String, String)> {
    let mut attributes = Vec::new();
    let mut rest = tag.get("<meta".len()..).unwrap_or("");

    loop {
        rest = rest.trim_start();
        if rest.is_empty() || rest.starts_with('>') || rest.starts_with('/') {
            break;
        }

        let name_end = rest
            .find(|character: char| {
                character.is_ascii_whitespace()
                    || character == '='
                    || character == '>'
                    || character == '/'
            })
            .unwrap_or(rest.len());
        if name_end == 0 {
            rest = &rest[1..];
            continue;
        }

        let name = rest[..name_end].to_ascii_lowercase();
        rest = rest[name_end..].trim_start();

        match rest.strip_prefix('=') {
            Some(after_equals) => {
                let (value, remaining) = read_attribute_value(after_equals.trim_start());
                attributes.push((name, value));
                rest = remaining;
            }
            None => {
                attributes.push((name, String::new()));
            }
        }
    }

    attributes
}

fn read_attribute_value(input: &str) -> (String, &str) {
    let bytes = input.as_bytes();
    if let Some(quote) = bytes
        .first()
        .copied()
        .filter(|byte| *byte == b'"' || *byte == b'\'')
    {
        let mut index = 1;
        while index < bytes.len() {
            if bytes[index] == quote {
                return (input[1..index].to_string(), &input[index + 1..]);
            }
            index += 1;
        }
        return (input[1..].to_string(), "");
    }

    let end = input
        .find(|character: char| character.is_ascii_whitespace() || character == '>')
        .unwrap_or(input.len());
    (input[..end].to_string(), &input[end..])
}

fn document_title(html: &str) -> Option<String> {
    let lowered = html.to_ascii_lowercase();
    let open = lowered.find("<title")?;
    let text_start = html[open..].find('>')? + open + 1;
    let close = lowered[text_start..].find("</title>")? + text_start;
    let title = clean_text(&html[text_start..close]);
    if title.is_empty() {
        None
    } else {
        Some(title)
    }
}

fn clean_text(input: &str) -> String {
    collapse_whitespace(&decode_xml_entities(input))
}

fn scholar_date(value: &str) -> Option<CslDate> {
    let normalized = value.trim().replace('/', "-");
    date_parts_from_iso(&normalized)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;
    use std::sync::Mutex;

    const PDF_BYTES: &[u8] = b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n";

    /// The body Aalto's bitstream endpoint serves behind a `charset` parameter.
    const PDF_14_BYTES: &[u8] = b"%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n";

    fn response(status: u16, content_type: Option<&str>, body: &[u8]) -> FetchedResponse {
        FetchedResponse {
            status,
            content_type: content_type.map(str::to_string),
            url: "https://example.test/".to_string(),
            body: body.to_vec(),
        }
    }

    struct ScriptedFetcher {
        heads: Mutex<VecDeque<Result<FetchedResponse, UrlError>>>,
        gets: Mutex<VecDeque<Result<FetchedResponse, UrlError>>>,
        requested: Mutex<Vec<(String, u64)>>,
    }

    impl ScriptedFetcher {
        fn new(
            heads: Vec<Result<FetchedResponse, UrlError>>,
            gets: Vec<Result<FetchedResponse, UrlError>>,
        ) -> Self {
            Self {
                heads: Mutex::new(heads.into()),
                gets: Mutex::new(gets.into()),
                requested: Mutex::new(Vec::new()),
            }
        }

        fn requested(&self) -> Vec<(String, u64)> {
            self.requested
                .lock()
                .expect("the request log should be available")
                .clone()
        }
    }

    impl UrlFetcher for ScriptedFetcher {
        fn head(&self, url: &str) -> Result<FetchedResponse, UrlError> {
            self.requested
                .lock()
                .expect("the request log should be available")
                .push((url.to_string(), 0));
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

        fn get(&self, url: &str, max_bytes: u64) -> Result<FetchedResponse, UrlError> {
            self.requested
                .lock()
                .expect("the request log should be available")
                .push((url.to_string(), max_bytes));
            self.gets
                .lock()
                .expect("the get script should be available")
                .pop_front()
                .map(|response| {
                    response.map(|mut fetched| {
                        // Fakes behave like a server with no redirects.
                        fetched.url = url.to_string();
                        fetched
                    })
                })
                .unwrap_or(Err(UrlError::Transport("no scripted GET".to_string())))
        }
    }

    const LANDING_HTML: &str = r#"<!DOCTYPE html>
<html><head>
  <title>Ignored because citation_title wins</title>
  <meta name="citation_title" content="Attention Is All You Need" />
  <meta content="Vaswani, Ashish" name="citation_author">
  <meta content='Noam Shazeer' name='citation_author'/>
  <meta name="citation_doi" content="https://doi.org/10.5555/ABC123">
  <meta name="citation_journal_title" content="NeurIPS">
  <meta name="citation_publication_date" content="2017/06/12">
  <meta name="citation_volume" content="30">
  <meta name="citation_firstpage" content="5998">
  <meta name="citation_lastpage" content="6008">
  <meta property="og:title" content="Ignored">
</head><body>paper</body></html>"#;

    const PDF_LANDING_HTML: &str = r#"<html><head>
  <meta name="citation_title" content="A paper with a PDF">
  <meta name="citation_author" content="Ada Lovelace">
  <meta name="citation_doi" content="10.5555/pdf-link">
  <meta name="citation_pdf_url" content="/files/paper.pdf">
</head><body></body></html>"#;

    #[test]
    fn extracts_the_scholar_tag_set() {
        let meta = extract_citation_meta(LANDING_HTML);

        assert!(meta.has_citation_tags);
        assert_eq!(meta.title.as_deref(), Some("Attention Is All You Need"));
        assert_eq!(
            meta.authors,
            vec!["Vaswani, Ashish".to_string(), "Noam Shazeer".to_string()]
        );
        assert_eq!(meta.doi.as_deref(), Some("10.5555/abc123"));
        assert_eq!(meta.container.as_deref(), Some("NeurIPS"));
        assert_eq!(meta.volume.as_deref(), Some("30"));
        assert_eq!(meta.issued.and_then(|date| date.year()), Some(2017));
        assert_eq!(meta.first_page.as_deref(), Some("5998"));
        assert_eq!(meta.last_page.as_deref(), Some("6008"));
    }

    #[test]
    fn builds_csl_from_citation_meta() {
        let meta = extract_citation_meta(LANDING_HTML);
        let csl = citation_csl(&meta, "https://example.test/paper").expect("CSL from the page");

        assert_eq!(csl.item_type, "article-journal");
        assert_eq!(csl.title.as_deref(), Some("Attention Is All You Need"));
        assert_eq!(csl.doi.as_deref(), Some("10.5555/abc123"));
        assert_eq!(csl.container_title.as_deref(), Some("NeurIPS"));
        assert_eq!(csl.page.as_deref(), Some("5998-6008"));
        assert_eq!(csl.url.as_deref(), Some("https://example.test/paper"));
        let authors = csl.author.expect("authors");
        assert_eq!(authors[0].family.as_deref(), Some("Vaswani"));
        assert_eq!(authors[0].given.as_deref(), Some("Ashish"));
    }

    #[test]
    fn falls_back_to_the_title_tag_and_decodes_entities() {
        let meta = extract_citation_meta(
            "<html><head><title>  Attention &amp; memory </title></head></html>",
        );

        assert!(!meta.has_citation_tags);
        assert_eq!(meta.title.as_deref(), Some("Attention & memory"));
    }

    #[test]
    fn ignores_tags_whose_name_is_not_meta() {
        let meta = extract_citation_meta(
            r#"<metal name="citation_title" content="Wrong"><meta name="citation_title" content="Right">"#,
        );

        assert_eq!(meta.title.as_deref(), Some("Right"));
    }

    #[test]
    fn resolves_a_direct_pdf_by_its_magic_when_the_type_is_wrong() {
        let fetcher = ScriptedFetcher::new(
            vec![Ok(response(200, Some("application/octet-stream"), b""))],
            vec![Ok(response(
                200,
                Some("application/octet-stream"),
                PDF_BYTES,
            ))],
        );

        let resolved = resolve_url("https://example.test/paper.pdf", &fetcher)
            .expect("the magic should be enough");

        assert_eq!(resolved.pdf.as_deref(), Some(PDF_BYTES));
        assert!(resolved.metadata.is_none());
        assert_eq!(
            fetcher.requested(),
            vec![
                ("https://example.test/paper.pdf".to_string(), 0),
                ("https://example.test/paper.pdf".to_string(), MAX_PDF_BYTES),
            ]
        );
    }

    #[test]
    fn rejects_a_declared_pdf_without_magic_bytes() {
        let fetcher = ScriptedFetcher::new(
            vec![Ok(response(200, Some("application/pdf"), b""))],
            vec![Ok(response(200, Some("application/pdf"), b"<html>nope"))],
        );

        let error = resolve_url("https://example.test/paper.pdf", &fetcher)
            .expect_err("a declared PDF must have magic bytes");

        assert!(matches!(error, UrlError::NotPdf(message) if message.contains("not readable")));
    }

    #[test]
    fn accepts_media_types_with_parameters() {
        let pdf_types = [
            "application/pdf",
            "Application/PDF",
            "application/pdf;charset=UTF-8",
            "application/pdf ; charset=UTF-8",
            "  application/x-pdf; charset=binary  ",
        ];
        for content_type in pdf_types {
            assert!(
                is_pdf_type(content_type),
                "expected a PDF type: {content_type:?}"
            );
        }

        let html_types = [
            "text/html",
            "TEXT/HTML",
            "text/html; charset=utf-8",
            "application/xhtml+xml;charset=UTF-8",
        ];
        for content_type in html_types {
            assert!(
                is_html_type(content_type),
                "expected an HTML type: {content_type:?}"
            );
        }

        let neither = ["application/octet-stream", "", "text/plain; charset=utf-8"];
        for content_type in neither {
            assert!(
                !is_pdf_type(content_type) && !is_html_type(content_type),
                "unexpected type: {content_type:?}"
            );
        }
    }

    #[test]
    fn a_pdf_type_with_a_charset_parameter_takes_the_direct_pdf_path() {
        let url = "https://aaltodoc.aalto.fi/server/api/core/bitstreams/d2aaa0f5-4d76-4342-8472-2694f68faabe/content";
        let fetcher = ScriptedFetcher::new(
            vec![Ok(response(
                200,
                Some("application/pdf;charset=UTF-8"),
                b"",
            ))],
            vec![Ok(response(
                200,
                Some("application/pdf;charset=UTF-8"),
                PDF_14_BYTES,
            ))],
        );

        let resolved = resolve_url(url, &fetcher).expect("the PDF hint should be enough");

        assert_eq!(resolved.pdf.as_deref(), Some(PDF_14_BYTES));
        assert!(resolved.metadata.is_none());
        assert_eq!(resolved.resolved_url, url);
        assert_eq!(
            fetcher.requested(),
            vec![(url.to_string(), 0), (url.to_string(), MAX_PDF_BYTES)],
            "a PDF hint costs one HEAD and one capped GET"
        );
    }

    #[test]
    fn an_html_type_with_a_charset_parameter_takes_the_landing_page_path() {
        let fetcher = ScriptedFetcher::new(
            vec![Ok(response(200, Some("text/html; charset=utf-8"), b""))],
            vec![Ok(response(
                200,
                Some("text/html; charset=utf-8"),
                LANDING_HTML.as_bytes(),
            ))],
        );

        let resolved = resolve_url("https://example.test/article", &fetcher)
            .expect("the HTML hint should reach the landing page");

        assert!(resolved.pdf.is_none());
        let metadata = resolved.metadata.expect("citation metadata");
        assert_eq!(metadata.doi.as_deref(), Some("10.5555/abc123"));
        assert_eq!(
            fetcher.requested(),
            vec![
                ("https://example.test/article".to_string(), 0),
                ("https://example.test/article".to_string(), MAX_HTML_BYTES),
            ],
            "an HTML hint costs one HEAD and one capped GET"
        );
    }

    #[test]
    fn a_declared_pdf_with_parameters_and_no_magic_bytes_is_reported_as_unreadable() {
        let fetcher = ScriptedFetcher::new(
            vec![Ok(response(
                200,
                Some("application/pdf;charset=UTF-8"),
                b"",
            ))],
            vec![Ok(response(
                200,
                Some("application/pdf;charset=UTF-8"),
                b"<html><head><title>Not a PDF</title></head></html>",
            ))],
        );

        let error = resolve_url("https://example.test/paper.pdf", &fetcher)
            .expect_err("a declared PDF without magic bytes must not become a page");

        assert!(
            matches!(
                error,
                UrlError::NotPdf(ref message)
                    if message.contains("declared a PDF") && message.contains("not readable")
            ),
            "unexpected error: {error:?}"
        );
    }

    #[test]
    fn chains_a_landing_page_to_its_relative_pdf_url() {
        let fetcher = ScriptedFetcher::new(
            vec![Ok(response(200, Some("text/html"), b""))],
            vec![
                Ok(response(
                    200,
                    Some("text/html; charset=utf-8"),
                    PDF_LANDING_HTML.as_bytes(),
                )),
                Ok(response(200, Some("application/pdf"), PDF_BYTES)),
            ],
        );

        let resolved = resolve_url("https://example.test/article/123", &fetcher)
            .expect("the landing page should chain to its PDF");

        assert_eq!(resolved.pdf.as_deref(), Some(PDF_BYTES));
        assert_eq!(
            resolved.resolved_url, "https://example.test/files/paper.pdf",
            "the effective URL of the PDF must be reported"
        );
        let metadata = resolved.metadata.expect("citation metadata");
        assert_eq!(metadata.title.as_deref(), Some("A paper with a PDF"));

        let requested = fetcher.requested();
        assert_eq!(requested[1].1, MAX_HTML_BYTES);
        assert_eq!(requested[2].0, "https://example.test/files/paper.pdf");
        assert_eq!(requested[2].1, MAX_PDF_BYTES);
    }

    #[test]
    fn returns_metadata_only_when_a_doi_has_no_pdf() {
        let fetcher = ScriptedFetcher::new(
            vec![Ok(response(200, Some("text/html"), b""))],
            vec![Ok(response(
                200,
                Some("text/html"),
                LANDING_HTML.as_bytes(),
            ))],
        );

        let resolved = resolve_url("https://example.test/article", &fetcher)
            .expect("a DOI page is metadata-only");

        assert!(resolved.pdf.is_none());
        let metadata = resolved.metadata.expect("citation metadata");
        assert_eq!(metadata.doi.as_deref(), Some("10.5555/abc123"));
    }

    #[test]
    fn rejects_an_html_page_with_no_paper_metadata() {
        let fetcher = ScriptedFetcher::new(
            vec![Ok(response(200, Some("text/html"), b""))],
            vec![Ok(response(
                200,
                Some("text/html"),
                b"<html><head><title>A blog</title></head><body>hello</body></html>",
            ))],
        );

        let error = resolve_url("https://example.test/blog", &fetcher)
            .expect_err("a blog is not a paper page");

        assert!(matches!(error, UrlError::NotAPaperPage));
    }

    #[test]
    fn rejects_a_response_over_the_pdf_cap() {
        let mut oversized = PDF_BYTES.to_vec();
        oversized.extend(std::iter::repeat_n(
            0u8,
            (MAX_PDF_BYTES as usize + 1) - PDF_BYTES.len(),
        ));
        let fetcher = ScriptedFetcher::new(
            vec![Ok(response(200, Some("application/pdf"), b""))],
            vec![Ok(response(200, Some("application/pdf"), &oversized))],
        );

        let error = resolve_url("https://example.test/huge.pdf", &fetcher)
            .expect_err("an oversized PDF must be rejected");

        assert!(matches!(error, UrlError::TooLarge(message) if message.contains("25 MB")));
    }

    #[test]
    fn reports_a_missing_page_as_not_found() {
        let fetcher = ScriptedFetcher::new(
            vec![Ok(response(404, Some("text/html"), b""))],
            vec![Ok(response(404, Some("text/html"), b""))],
        );

        let error = resolve_url("https://example.test/missing.pdf", &fetcher)
            .expect_err("a 404 must surface");

        assert!(matches!(error, UrlError::NotFound(_)));
    }

    #[test]
    fn validates_https_urls_only() {
        let accepted = [
            "https://example.test/paper.pdf",
            "  https://example.test/a?b=1#c  ",
            "HTTPS://EXAMPLE.TEST/paper",
        ];
        for url in accepted {
            assert!(validate_url(url).is_ok(), "accepted {url}");
        }

        let rejected = [
            "",
            "   ",
            "http://example.test/paper.pdf",
            "example.test/x",
            "https://",
            "https:///path",
            "https://example.test/a b",
        ];
        for url in rejected {
            assert!(validate_url(url).is_err(), "accepted {url}");
        }
    }

    #[test]
    fn resolves_relative_pdf_links() {
        let base = "https://example.test/articles/2020/paper.html?ref=1";

        let cases = [
            ("https://cdn.test/a.pdf", "https://cdn.test/a.pdf"),
            ("/files/a.pdf", "https://example.test/files/a.pdf"),
            ("//cdn.test/a.pdf", "https://cdn.test/a.pdf"),
            ("a.pdf", "https://example.test/articles/2020/a.pdf"),
        ];
        for (reference, expected) in cases {
            assert_eq!(
                absolute_url(base, reference).expect("the link should resolve"),
                expected,
                "reference {reference}"
            );
        }

        assert!(matches!(
            absolute_url(base, "http://cdn.test/a.pdf"),
            Err(UrlError::Validation(_))
        ));
    }

    #[test]
    fn reports_the_redirect_cap() {
        assert_eq!(MAX_REDIRECTS, 5);
        assert_eq!(REQUEST_TIMEOUT, Duration::from_secs(15));
    }

    #[test]
    fn a_failing_head_falls_back_to_sniffing_the_get() {
        let fetcher = ScriptedFetcher::new(
            vec![Err(UrlError::Transport("405".to_string()))],
            vec![Ok(response(200, None, PDF_BYTES))],
        );

        let resolved = resolve_url("https://example.test/paper", &fetcher)
            .expect("the GET should decide when HEAD fails");

        assert_eq!(resolved.pdf.as_deref(), Some(PDF_BYTES));
    }

    #[test]
    fn a_bad_scheme_never_reaches_the_network() {
        let fetcher = ScriptedFetcher::new(vec![], vec![]);

        let error = resolve_url("http://example.test/paper.pdf", &fetcher)
            .expect_err("http must be rejected");

        assert!(matches!(error, UrlError::Validation(_)));
        assert!(fetcher.requested().is_empty());
    }
}
