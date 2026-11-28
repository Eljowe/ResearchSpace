//! The HTTP boundary for metadata lookups.
//!
//! [`HttpFetcher`] is the seam the tests use: recorded fixtures and scripted
//! 429/200 responses are fed through it, so no test touches the network. The
//! production implementation is a small blocking `reqwest::blocking::Client`
//! wrapper; the command runs it on Tauri's blocking pool, never on the UI
//! thread.
//!
//! Retry policy (M1-01): 429 and 5xx are retried three times in total, waiting
//! 1 s then 2 s between attempts. A response that is still retryable after the
//! third attempt becomes `E_METADATA_UPSTREAM` at the command edge.

use std::fmt;
use std::io::Read;
use std::time::Duration;

use super::MetadataError;

/// Identifies the application to Crossref and arXiv, as both APIs request.
pub const USER_AGENT: &str = concat!(
    "researchSpace/",
    env!("CARGO_PKG_VERSION"),
    " (desktop research workspace; metadata lookup)"
);

/// Request timeout for one attempt.
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);

/// Largest metadata body accepted. Crossref and arXiv records are kilobytes;
/// a body past this is not a record, and an uncapped read would let a hostile
/// endpoint fill memory.
pub const MAX_BODY_BYTES: u64 = 4 * 1024 * 1024;

/// A response from a metadata endpoint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FetchResponse {
    pub status: u16,
    pub body: String,
}

/// A transport failure before any HTTP response was available.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FetchFailure {
    message: String,
}

impl FetchFailure {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl fmt::Display for FetchFailure {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for FetchFailure {}

/// The injectable HTTP boundary. `headers` are additional request headers.
pub trait HttpFetcher: Send + Sync {
    fn fetch(&self, url: &str, headers: &[(&str, &str)]) -> Result<FetchResponse, FetchFailure>;
}

/// How many times to try and how long to wait between attempts.
///
/// The default is the product policy: three attempts, 1 s then 2 s. Tests use
/// [`RetryPolicy::immediate`] so retry coverage never slows the suite.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RetryPolicy {
    pub max_attempts: u32,
    pub base_delay: Duration,
}

impl RetryPolicy {
    pub const fn new(max_attempts: u32, base_delay: Duration) -> Self {
        Self {
            max_attempts,
            base_delay,
        }
    }

    /// No sleeping, for tests that exercise the retry count.
    pub const fn immediate() -> Self {
        Self {
            max_attempts: 3,
            base_delay: Duration::ZERO,
        }
    }

    /// Backoff before attempt `attempt + 1`: base * 2^attempt.
    pub fn delay_for(&self, attempt: u32) -> Duration {
        let factor = 2u32.checked_pow(attempt).unwrap_or(u32::MAX);
        self.base_delay.saturating_mul(factor)
    }
}

impl Default for RetryPolicy {
    fn default() -> Self {
        Self {
            max_attempts: 3,
            base_delay: Duration::from_secs(1),
        }
    }
}

/// Fetches `url`, retrying 429 and 5xx responses according to `policy`.
///
/// Non-retryable HTTP statuses are returned unchanged so the caller can map
/// them to a user-facing message; transport failures are not retried because
/// the product policy names 429/5xx only.
pub fn fetch_with_retry(
    fetcher: &dyn HttpFetcher,
    url: &str,
    headers: &[(&str, &str)],
    policy: RetryPolicy,
) -> Result<FetchResponse, MetadataError> {
    let attempts = policy.max_attempts.max(1);
    for attempt in 0..attempts {
        let response = fetcher.fetch(url, headers).map_err(|error| {
            MetadataError::Upstream(format!("request to {url} failed: {error}"))
        })?;

        if !is_retryable(response.status) {
            return Ok(response);
        }

        if attempt + 1 == attempts {
            return Err(MetadataError::Upstream(format!(
                "{url} returned HTTP {} after {attempts} attempts",
                response.status
            )));
        }

        let delay = policy.delay_for(attempt);
        if !delay.is_zero() {
            std::thread::sleep(delay);
        }
    }

    Err(MetadataError::Upstream(format!("could not fetch {url}")))
}

fn is_retryable(status: u16) -> bool {
    status == 429 || (500..=599).contains(&status)
}

/// Production fetcher backed by `reqwest`'s blocking client with rustls.
///
/// Construction is cheap relative to a lookup, but the client is still shared
/// across requests by the caller when it is reused.
pub struct ReqwestFetcher {
    client: reqwest::blocking::Client,
}

impl ReqwestFetcher {
    pub fn new() -> Result<Self, MetadataError> {
        let client = reqwest::blocking::Client::builder()
            .timeout(REQUEST_TIMEOUT)
            .user_agent(USER_AGENT)
            .build()
            .map_err(|error| {
                MetadataError::Upstream(format!("cannot create the HTTP client: {error}"))
            })?;
        Ok(Self { client })
    }
}

impl HttpFetcher for ReqwestFetcher {
    fn fetch(&self, url: &str, headers: &[(&str, &str)]) -> Result<FetchResponse, FetchFailure> {
        let mut request = self
            .client
            .get(url)
            .header(reqwest::header::USER_AGENT, USER_AGENT);
        for (name, value) in headers {
            request = request.header(*name, *value);
        }

        let response = request
            .send()
            .map_err(|error| FetchFailure::new(error.to_string()))?;
        let status = response.status().as_u16();
        let body = read_capped_body(response, url)?;
        Ok(FetchResponse { status, body })
    }
}

/// Reads at most [`MAX_BODY_BYTES`] from `response` as lossy UTF-8.
///
/// One byte past the cap is read so an oversized body is detectable without
/// ever holding more than the cap plus one byte.
fn read_capped_body(response: impl Read, url: &str) -> Result<String, FetchFailure> {
    let mut body = Vec::new();
    response
        .take(MAX_BODY_BYTES.saturating_add(1))
        .read_to_end(&mut body)
        .map_err(|error| FetchFailure::new(error.to_string()))?;
    if body.len() as u64 > MAX_BODY_BYTES {
        return Err(FetchFailure::new(format!(
            "the response from {url} is larger than the {} MB metadata limit",
            MAX_BODY_BYTES / (1024 * 1024)
        )));
    }
    Ok(String::from_utf8_lossy(&body).into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::VecDeque;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;

    struct ScriptedFetcher {
        responses: Mutex<VecDeque<Result<FetchResponse, FetchFailure>>>,
        calls: AtomicUsize,
        urls: Mutex<Vec<String>>,
    }

    impl ScriptedFetcher {
        fn new(responses: Vec<Result<FetchResponse, FetchFailure>>) -> Self {
            Self {
                responses: Mutex::new(responses.into()),
                calls: AtomicUsize::new(0),
                urls: Mutex::new(Vec::new()),
            }
        }

        fn calls(&self) -> usize {
            self.calls.load(Ordering::SeqCst)
        }
    }

    impl HttpFetcher for ScriptedFetcher {
        fn fetch(
            &self,
            url: &str,
            _headers: &[(&str, &str)],
        ) -> Result<FetchResponse, FetchFailure> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            self.urls
                .lock()
                .expect("the URL log should be available")
                .push(url.to_string());
            self.responses
                .lock()
                .expect("the script should be available")
                .pop_front()
                .unwrap_or_else(|| {
                    Ok(FetchResponse {
                        status: 200,
                        body: String::new(),
                    })
                })
        }
    }

    fn response(status: u16, body: &str) -> Result<FetchResponse, FetchFailure> {
        Ok(FetchResponse {
            status,
            body: body.to_string(),
        })
    }

    #[test]
    fn retries_a_429_then_returns_the_successful_response() {
        let fetcher = ScriptedFetcher::new(vec![response(429, ""), response(200, "ok")]);

        let result = fetch_with_retry(
            &fetcher,
            "https://api.crossref.org/works/10.1000/example",
            &[],
            RetryPolicy::immediate(),
        )
        .expect("the second attempt should succeed");

        assert_eq!(result.status, 200);
        assert_eq!(result.body, "ok");
        assert_eq!(fetcher.calls(), 2);
    }

    #[test]
    fn retries_a_5xx_then_returns_the_successful_response() {
        let fetcher = ScriptedFetcher::new(vec![response(503, ""), response(200, "ok")]);

        let result = fetch_with_retry(
            &fetcher,
            "https://example.test",
            &[],
            RetryPolicy::immediate(),
        )
        .expect("the second attempt should succeed");

        assert_eq!(result.status, 200);
        assert_eq!(fetcher.calls(), 2);
    }

    #[test]
    fn a_permanent_429_fails_after_three_attempts() {
        let fetcher = ScriptedFetcher::new(vec![
            response(429, ""),
            response(429, ""),
            response(429, ""),
        ]);

        let error = fetch_with_retry(
            &fetcher,
            "https://export.arxiv.org/api/query?id_list=1706.03762",
            &[],
            RetryPolicy::immediate(),
        )
        .expect_err("three 429 responses must fail the lookup");

        assert!(matches!(error, MetadataError::Upstream(_)));
        assert_eq!(fetcher.calls(), 3);
    }

    #[test]
    fn a_non_retryable_status_is_returned_to_the_caller_immediately() {
        let fetcher = ScriptedFetcher::new(vec![response(404, "missing")]);

        let result = fetch_with_retry(
            &fetcher,
            "https://example.test",
            &[],
            RetryPolicy::immediate(),
        )
        .expect("a 404 is a response, not a retry failure");

        assert_eq!(result.status, 404);
        assert_eq!(fetcher.calls(), 1);
    }

    #[test]
    fn a_transport_failure_is_not_retried() {
        let fetcher = ScriptedFetcher::new(vec![Err(FetchFailure::new("timed out"))]);

        let error = fetch_with_retry(
            &fetcher,
            "https://example.test",
            &[],
            RetryPolicy::immediate(),
        )
        .expect_err("a transport failure must surface");

        assert!(matches!(error, MetadataError::Upstream(_)));
        assert_eq!(fetcher.calls(), 1);
    }

    #[test]
    fn default_policy_waits_one_and_two_seconds() {
        let policy = RetryPolicy::default();
        assert_eq!(policy.max_attempts, 3);
        assert_eq!(policy.delay_for(0), Duration::from_secs(1));
        assert_eq!(policy.delay_for(1), Duration::from_secs(2));
        assert_eq!(policy.delay_for(2), Duration::from_secs(4));
    }

    #[test]
    fn rejects_a_metadata_body_over_the_cap() {
        let oversized = vec![b'a'; MAX_BODY_BYTES as usize + 1];
        let error = read_capped_body(std::io::Cursor::new(oversized), "https://example.test")
            .expect_err("a body over the cap must fail");
        assert!(error.to_string().contains("metadata limit"));

        let accepted = read_capped_body(
            std::io::Cursor::new(vec![b'a'; MAX_BODY_BYTES as usize]),
            "https://example.test",
        )
        .expect("a body at the cap is accepted");
        assert_eq!(accepted.len(), MAX_BODY_BYTES as usize);
    }
}
