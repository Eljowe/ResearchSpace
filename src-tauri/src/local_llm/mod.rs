//! Local LLM generation through Ollama on the loopback interface.
//!
//! The renderer never talks to Ollama: its CORS policy rejects the Tauri
//! webview origin, and the renderer's LLM timeout is shorter than a local
//! generation. The Rust side owns the HTTP calls, so the endpoint arrives from
//! the command layer, which resolves it through
//! [`crate::local_runtime::service`]; it never comes from settings or the
//! renderer directly. Only loopback addresses are accepted
//! ([`validate_endpoint`]).
//!
//! `status` probes `/api/tags` and always succeeds; `complete` posts one
//! non-streaming `/api/chat` request and reports an unreachable server, a
//! missing model, or a timeout as data ([`LocalLlmOutcome`]) rather than as a
//! command error. Only a bad argument or an unbuildable HTTP client is an
//! `AppError`, which the command layer maps for the renderer.

use std::sync::OnceLock;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::error::AppError;

/// Ollama's default address, and the endpoint a caller falls back to when no
/// server has been resolved yet. Loopback only.
pub const DEFAULT_ENDPOINT: &str = "http://127.0.0.1:11434";

/// `/api/tags` probe budget; Ollama answers a local listing in milliseconds.
const STATUS_TIMEOUT: Duration = Duration::from_secs(3);
/// `/api/chat` budget. A local 8k-context generation is minutes, not seconds.
const COMPLETE_TIMEOUT: Duration = Duration::from_secs(600);
/// Ollama's default context when a request does not pin one.
const DEFAULT_NUM_CTX: u32 = 8192;
/// Largest `/api/tags` body accepted; a model listing is kilobytes.
const MAX_TAGS_BODY_BYTES: usize = 1024 * 1024;
/// Largest `/api/chat` body accepted; a 32k-token JSON reply is far below this,
/// and an uncapped read would let a misbehaving server exhaust memory.
const MAX_COMPLETE_BODY_BYTES: usize = 8 * 1024 * 1024;
/// Fixed sampling seed: briefs are cached by `(contentHash, promptVersion, model)`,
/// so the same request should produce the same text.
const SEED: u32 = 42;
/// How long the model stays loaded after the request.
const KEEP_ALIVE: &str = "5m";

const MAX_MODEL_CHARS: usize = 200;
const MAX_SYSTEM_CHARS: usize = 32_000;
const MAX_USER_CHARS: usize = 400_000;
const MAX_OUTPUT_TOKENS: u32 = 32_768;
const MIN_NUM_CTX: u32 = 2_048;
const MAX_NUM_CTX: u32 = 32_768;

/// What `local_llm_status` reports to the settings screen.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalLlmStatus {
    /// True when `/api/tags` answered, even if no model is installed.
    pub running: bool,
    /// Installed model tags, deduplicated and sorted.
    pub models: Vec<String>,
    pub endpoint: String,
}

/// One `local_llm_complete` request. Fields arrive camelCase from the renderer.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalLlmInput {
    pub model: String,
    pub system: String,
    pub user: String,
    pub max_output_tokens: u32,
    pub temperature: f32,
    #[serde(default)]
    pub num_ctx: Option<u32>,
}

/// Token counts reported by Ollama for one completion.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalLlmUsage {
    pub input_tokens: u32,
    pub output_tokens: u32,
}

/// Why Ollama could not serve the request and the user can fix it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum UnavailableReason {
    NotRunning,
    ModelMissing,
}

/// Why the request failed without a user-side fix.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FailedReason {
    Timeout,
    Upstream,
}

/// Why generation ended. Only Ollama's `stop` and `length` are meaningful here.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FinishReason {
    Stop,
    Length,
    Other,
}

/// The `local_llm_complete` result.
///
/// Serialises as one of:
///
/// ```json
/// {"status":"ok","text":"...","usage":{"inputTokens":1,"outputTokens":2},"finishReason":"stop"}
/// {"status":"unavailable","reason":"notRunning","message":"...","model":"..."}
/// {"status":"failed","reason":"timeout","message":"..."}
/// ```
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(
    tag = "status",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum LocalLlmOutcome {
    #[serde(rename = "ok")]
    Ok {
        text: String,
        usage: LocalLlmUsage,
        finish_reason: FinishReason,
    },
    #[serde(rename = "unavailable")]
    Unavailable {
        reason: UnavailableReason,
        message: String,
        model: String,
    },
    #[serde(rename = "failed")]
    Failed {
        reason: FailedReason,
        message: String,
    },
}

/// Shared client. Building it cannot fail in practice, but a failure is kept so
/// no `unwrap` is needed; redirects are never followed off the loopback endpoint.
static CLIENT: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();

fn client() -> Result<&'static reqwest::Client, AppError> {
    match CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|error| format!("the local LLM HTTP client could not be created: {error}"))
    }) {
        Ok(client) => Ok(client),
        Err(message) => Err(AppError::Internal(message.clone())),
    }
}

/// A response body read within its cap, or the fact that it exceeded it.
enum CappedBody {
    Body(String),
    TooLarge,
}

/// Reads `response` in chunks, stopping at `cap` bytes.
///
/// The body is decoded as lossy UTF-8: Ollama sends UTF-8 JSON, and the caller
/// never echoes the body back to the renderer.
async fn read_capped_body(
    mut response: reqwest::Response,
    cap: usize,
) -> Result<CappedBody, reqwest::Error> {
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        if exceeds_cap(body.len(), chunk.len(), cap) {
            return Ok(CappedBody::TooLarge);
        }
        body.extend_from_slice(&chunk);
    }
    Ok(CappedBody::Body(
        String::from_utf8_lossy(&body).into_owned(),
    ))
}

/// True when one more chunk would take the body past `cap`.
fn exceeds_cap(body_len: usize, chunk_len: usize, cap: usize) -> bool {
    body_len.saturating_add(chunk_len) > cap
}

/// Lists installed models at `endpoint`. Never fails: an unreachable server is
/// `running:false`, and an endpoint that is not loopback is treated the same.
pub async fn status(endpoint: &str) -> LocalLlmStatus {
    let models = if validate_endpoint(endpoint).is_ok() {
        installed_models(endpoint).await
    } else {
        None
    };

    match models {
        Some(models) => LocalLlmStatus {
            running: true,
            models,
            endpoint: endpoint.to_string(),
        },
        None => LocalLlmStatus {
            running: false,
            models: Vec::new(),
            endpoint: endpoint.to_string(),
        },
    }
}

/// One `GET /api/tags`. Any failure, including a malformed body, is `None`.
async fn installed_models(endpoint: &str) -> Option<Vec<String>> {
    let client = client().ok()?;
    let response = client
        .get(format!("{endpoint}/api/tags"))
        .timeout(STATUS_TIMEOUT)
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let body = match read_capped_body(response, MAX_TAGS_BODY_BYTES).await {
        Ok(CappedBody::Body(body)) => body,
        _ => return None,
    };
    model_names_from_tags(&body)
}

/// Model names from an `/api/tags` body, deduplicated and sorted. `None` when
/// the body is not a readable listing.
///
/// Shared with [`crate::local_runtime::service`], whose health probe uses the
/// blocking client.
pub(crate) fn model_names_from_tags(body: &str) -> Option<Vec<String>> {
    serde_json::from_str::<TagsResponse>(body)
        .ok()
        .map(|tags| tags.model_names())
}

/// Runs one non-streaming chat completion at `endpoint`.
///
/// Validation failures are `AppError::Validation`; everything after the request
/// leaves is an outcome, so the renderer can show a fixable message.
pub async fn complete(endpoint: &str, input: LocalLlmInput) -> Result<LocalLlmOutcome, AppError> {
    validate_endpoint(endpoint)?;
    validate(&input)?;
    let client = client()?;

    let response = match client
        .post(format!("{endpoint}/api/chat"))
        .timeout(COMPLETE_TIMEOUT)
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(chat_body(&input).to_string())
        .send()
        .await
    {
        Ok(response) => response,
        Err(error) => return Ok(send_failure(&error, endpoint, &input.model)),
    };

    let status = response.status();
    if !status.is_success() {
        return Ok(http_failure(status, &input.model));
    }

    let body = match read_capped_body(response, MAX_COMPLETE_BODY_BYTES).await {
        Ok(CappedBody::Body(body)) => body,
        Ok(CappedBody::TooLarge) => return Ok(unreadable_response(status)),
        Err(error) => return Ok(read_failure(&error, status)),
    };
    let parsed = match serde_json::from_str::<ChatResponse>(&body) {
        Ok(parsed) => parsed,
        Err(_) => return Ok(unreadable_response(status)),
    };

    Ok(parsed
        .into_outcome()
        .unwrap_or_else(|| unreadable_response(status)))
}

/// Rejects anything but a loopback endpoint with an explicit numeric port.
///
/// The endpoint is resolved in Rust (never by the renderer), but the check keeps
/// a future call site from sending a request off the machine.
pub fn validate_endpoint(endpoint: &str) -> Result<(), AppError> {
    const MESSAGE: &str =
        "The local model endpoint must be http://127.0.0.1:<port> or http://localhost:<port>.";

    let Some(rest) = endpoint.strip_prefix("http://") else {
        return Err(AppError::Validation(MESSAGE.to_string()));
    };
    let Some((host, port)) = rest.rsplit_once(':') else {
        return Err(AppError::Validation(MESSAGE.to_string()));
    };
    if host != "127.0.0.1" && host != "localhost" {
        return Err(AppError::Validation(MESSAGE.to_string()));
    }
    let numeric = !port.is_empty() && port.bytes().all(|byte| byte.is_ascii_digit());
    match port.parse::<u16>() {
        Ok(value) if numeric && value > 0 => Ok(()),
        _ => Err(AppError::Validation(MESSAGE.to_string())),
    }
}

/// Rejects anything Ollama could not receive or the renderer mis-sized.
fn validate(input: &LocalLlmInput) -> Result<(), AppError> {
    let model_chars = input.model.chars().count();
    if !(1..=MAX_MODEL_CHARS).contains(&model_chars) || !is_model_tag(&input.model) {
        return Err(AppError::Validation(
            "The model name must be 1 to 200 characters of letters, digits, and . _ : / -."
                .to_string(),
        ));
    }

    let system_chars = input.system.chars().count();
    if !(1..=MAX_SYSTEM_CHARS).contains(&system_chars) {
        return Err(AppError::Validation(
            "The system prompt must be 1 to 32,000 characters.".to_string(),
        ));
    }

    let user_chars = input.user.chars().count();
    if !(1..=MAX_USER_CHARS).contains(&user_chars) {
        return Err(AppError::Validation(
            "The user prompt must be 1 to 400,000 characters.".to_string(),
        ));
    }

    if !(1..=MAX_OUTPUT_TOKENS).contains(&input.max_output_tokens) {
        return Err(AppError::Validation(
            "The output token limit must be between 1 and 32,768.".to_string(),
        ));
    }

    if !input.temperature.is_finite() || !(0.0..=2.0).contains(&input.temperature) {
        return Err(AppError::Validation(
            "The temperature must be a number between 0.0 and 2.0.".to_string(),
        ));
    }

    if let Some(num_ctx) = input.num_ctx {
        if !(MIN_NUM_CTX..=MAX_NUM_CTX).contains(&num_ctx) {
            return Err(AppError::Validation(
                "The context window must be between 2,048 and 32,768 tokens.".to_string(),
            ));
        }
    }

    Ok(())
}

/// `[A-Za-z0-9][A-Za-z0-9._:/-]*`: an Ollama tag such as `llama3.2:3b`.
///
/// Shared with [`crate::local_runtime::models`], which validates a model before
/// a pull so the server never sees a malformed tag.
pub(crate) fn is_model_tag(model: &str) -> bool {
    let mut chars = model.chars();
    match chars.next() {
        Some(first) if first.is_ascii_alphanumeric() => {}
        _ => return false,
    }
    chars.all(|character| {
        character.is_ascii_alphanumeric() || matches!(character, '.' | '_' | ':' | '/' | '-')
    })
}

/// The exact `/api/chat` body. Kept separate so a test can pin every field.
fn chat_body(input: &LocalLlmInput) -> Value {
    json!({
        "model": input.model,
        "messages": [
            { "role": "system", "content": input.system },
            { "role": "user", "content": input.user },
        ],
        "stream": false,
        "format": "json",
        "think": false,
        "keep_alive": KEEP_ALIVE,
        "options": {
            "temperature": input.temperature,
            "num_ctx": input.num_ctx.unwrap_or(DEFAULT_NUM_CTX),
            "num_predict": input.max_output_tokens,
            "seed": SEED,
        },
    })
}

/// Maps a send failure: a refused connection is "the server is not running", a
/// timeout is retryable advice, and anything else is upstream. Never the body.
fn send_failure(error: &reqwest::Error, endpoint: &str, model: &str) -> LocalLlmOutcome {
    if error.is_timeout() {
        return timed_out();
    }
    if error.is_connect() {
        return LocalLlmOutcome::Unavailable {
            reason: UnavailableReason::NotRunning,
            message: format!(
                "The local model server is not running at {endpoint}. Open Settings → Providers and try again."
            ),
            model: model.to_string(),
        };
    }
    failed(
        FailedReason::Upstream,
        "The request to Ollama failed before a response arrived.".to_string(),
    )
}

/// Maps a non-2xx response. `404` is Ollama's "model not found".
fn http_failure(status: reqwest::StatusCode, model: &str) -> LocalLlmOutcome {
    if status == reqwest::StatusCode::NOT_FOUND {
        return LocalLlmOutcome::Unavailable {
            reason: UnavailableReason::ModelMissing,
            message: format!("Model {model} is not installed. Run: ollama pull {model}"),
            model: model.to_string(),
        };
    }
    failed(
        FailedReason::Upstream,
        format!("Ollama returned HTTP {status}. Check the Ollama log and try again."),
    )
}

/// Maps a body read or JSON failure; the status is known and safe to name.
fn read_failure(error: &reqwest::Error, status: reqwest::StatusCode) -> LocalLlmOutcome {
    if error.is_timeout() {
        return timed_out();
    }
    unreadable_response(status)
}

/// A 2xx body the client could not use. The status is safe to name; the body is
/// never echoed, because it may contain prompt text.
fn unreadable_response(status: reqwest::StatusCode) -> LocalLlmOutcome {
    failed(
        FailedReason::Upstream,
        format!(
            "Ollama returned HTTP {status} with an unreadable response. Check the model and try again."
        ),
    )
}

fn timed_out() -> LocalLlmOutcome {
    failed(
        FailedReason::Timeout,
        "The local model did not finish within 10 minutes. Try a smaller model.".to_string(),
    )
}

fn failed(reason: FailedReason, message: String) -> LocalLlmOutcome {
    LocalLlmOutcome::Failed { reason, message }
}

/// `GET /api/tags` body; only the install list is used.
#[derive(Debug, Default, Deserialize)]
struct TagsResponse {
    #[serde(default)]
    models: Vec<TagEntry>,
}

/// One tag entry. Ollama names the field `name`; older builds used `model`.
#[derive(Debug, Default, Deserialize)]
struct TagEntry {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    model: Option<String>,
}

impl TagsResponse {
    fn model_names(&self) -> Vec<String> {
        let mut names: Vec<String> = self
            .models
            .iter()
            .filter_map(|entry| model_name(entry).map(str::to_string))
            .collect();
        names.sort();
        names.dedup();
        names
    }
}

fn model_name(entry: &TagEntry) -> Option<&str> {
    let name = entry.name.as_deref().filter(|name| !name.is_empty());
    name.or_else(|| entry.model.as_deref().filter(|model| !model.is_empty()))
}

/// `POST /api/chat` body: only the fields the brief needs.
#[derive(Debug, Default, Deserialize)]
struct ChatResponse {
    #[serde(default)]
    message: Option<ChatMessage>,
    #[serde(default)]
    prompt_eval_count: Option<u32>,
    #[serde(default)]
    eval_count: Option<u32>,
    #[serde(default)]
    done_reason: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
struct ChatMessage {
    #[serde(default)]
    content: Option<String>,
}

impl ChatResponse {
    /// `None` when the body carries no message content; the caller maps that to
    /// `failed/upstream` rather than inventing an empty brief.
    fn into_outcome(self) -> Option<LocalLlmOutcome> {
        let Self {
            message,
            prompt_eval_count,
            eval_count,
            done_reason,
        } = self;
        let text = message.and_then(|message| message.content)?;
        Some(LocalLlmOutcome::Ok {
            text,
            usage: LocalLlmUsage {
                input_tokens: prompt_eval_count.unwrap_or(0),
                output_tokens: eval_count.unwrap_or(0),
            },
            finish_reason: match done_reason.as_deref() {
                Some("stop") => FinishReason::Stop,
                Some("length") => FinishReason::Length,
                _ => FinishReason::Other,
            },
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_input() -> LocalLlmInput {
        LocalLlmInput {
            model: "llama3.2:3b".to_string(),
            system: "You are a careful reader.".to_string(),
            user: "Summarise the paper.".to_string(),
            max_output_tokens: 4_096,
            temperature: 0.5,
            num_ctx: Some(8_192),
        }
    }

    #[test]
    fn caps_a_body_at_the_chunk_boundary() {
        assert!(!exceeds_cap(0, 10, 10));
        assert!(exceeds_cap(10, 1, 10));
        assert!(exceeds_cap(usize::MAX, 1, usize::MAX - 1));
    }

    #[test]
    fn accepts_only_loopback_endpoints_with_a_numeric_port() {
        for valid in [
            "http://127.0.0.1:11434",
            "http://localhost:11435",
            "http://127.0.0.1:1",
            "http://localhost:65535",
        ] {
            assert!(validate_endpoint(valid).is_ok(), "rejected {valid}");
        }

        for invalid in [
            "",
            "127.0.0.1:11434",
            "http://0.0.0.0:11434",
            "http://example.com:11434",
            "http://127.0.0.1",
            "http://127.0.0.1:",
            "http://127.0.0.1:0",
            "http://127.0.0.1:11434/api/tags",
            "https://127.0.0.1:11434",
            "http://[::1]:11434",
            "http://127.0.0.1:65536",
            "http://127.0.0.1:+11434",
            " http://127.0.0.1:11434",
            "http://127.0.0.1:11434 ",
        ] {
            match validate_endpoint(invalid) {
                Err(AppError::Validation(message)) => assert!(!message.is_empty()),
                other => panic!("accepted {invalid:?}: {other:?}"),
            }
        }
    }

    #[test]
    fn validates_every_bound_and_the_model_tag_shape() {
        let long_model = "a".repeat(MAX_MODEL_CHARS);
        let cases: Vec<(&str, LocalLlmInput, bool)> = vec![
            ("base", sample_input(), true),
            (
                "empty model",
                LocalLlmInput {
                    model: String::new(),
                    ..sample_input()
                },
                false,
            ),
            (
                "one-char model",
                LocalLlmInput {
                    model: "a".to_string(),
                    ..sample_input()
                },
                true,
            ),
            (
                "model at limit",
                LocalLlmInput {
                    model: long_model.clone(),
                    ..sample_input()
                },
                true,
            ),
            (
                "model over limit",
                LocalLlmInput {
                    model: "a".repeat(MAX_MODEL_CHARS + 1),
                    ..sample_input()
                },
                false,
            ),
            (
                "model with a space",
                LocalLlmInput {
                    model: "llama 3".to_string(),
                    ..sample_input()
                },
                false,
            ),
            (
                "model starting with a dot",
                LocalLlmInput {
                    model: ".llama".to_string(),
                    ..sample_input()
                },
                false,
            ),
            (
                "model with a slash",
                LocalLlmInput {
                    model: "library/llama3.2:3b".to_string(),
                    ..sample_input()
                },
                true,
            ),
            (
                "empty system",
                LocalLlmInput {
                    system: String::new(),
                    ..sample_input()
                },
                false,
            ),
            (
                "system at limit",
                LocalLlmInput {
                    system: "s".repeat(MAX_SYSTEM_CHARS),
                    ..sample_input()
                },
                true,
            ),
            (
                "system over limit",
                LocalLlmInput {
                    system: "s".repeat(MAX_SYSTEM_CHARS + 1),
                    ..sample_input()
                },
                false,
            ),
            (
                "empty user",
                LocalLlmInput {
                    user: String::new(),
                    ..sample_input()
                },
                false,
            ),
            (
                "user at limit",
                LocalLlmInput {
                    user: "u".repeat(MAX_USER_CHARS),
                    ..sample_input()
                },
                true,
            ),
            (
                "user over limit",
                LocalLlmInput {
                    user: "u".repeat(MAX_USER_CHARS + 1),
                    ..sample_input()
                },
                false,
            ),
            (
                "zero output tokens",
                LocalLlmInput {
                    max_output_tokens: 0,
                    ..sample_input()
                },
                false,
            ),
            (
                "one output token",
                LocalLlmInput {
                    max_output_tokens: 1,
                    ..sample_input()
                },
                true,
            ),
            (
                "output at limit",
                LocalLlmInput {
                    max_output_tokens: MAX_OUTPUT_TOKENS,
                    ..sample_input()
                },
                true,
            ),
            (
                "output over limit",
                LocalLlmInput {
                    max_output_tokens: MAX_OUTPUT_TOKENS + 1,
                    ..sample_input()
                },
                false,
            ),
            (
                "temperature below zero",
                LocalLlmInput {
                    temperature: -0.1,
                    ..sample_input()
                },
                false,
            ),
            (
                "temperature at zero",
                LocalLlmInput {
                    temperature: 0.0,
                    ..sample_input()
                },
                true,
            ),
            (
                "temperature at two",
                LocalLlmInput {
                    temperature: 2.0,
                    ..sample_input()
                },
                true,
            ),
            (
                "temperature above two",
                LocalLlmInput {
                    temperature: 2.1,
                    ..sample_input()
                },
                false,
            ),
            (
                "temperature NaN",
                LocalLlmInput {
                    temperature: f32::NAN,
                    ..sample_input()
                },
                false,
            ),
            (
                "temperature infinite",
                LocalLlmInput {
                    temperature: f32::INFINITY,
                    ..sample_input()
                },
                false,
            ),
            (
                "context below minimum",
                LocalLlmInput {
                    num_ctx: Some(MIN_NUM_CTX - 1),
                    ..sample_input()
                },
                false,
            ),
            (
                "context at minimum",
                LocalLlmInput {
                    num_ctx: Some(MIN_NUM_CTX),
                    ..sample_input()
                },
                true,
            ),
            (
                "context at maximum",
                LocalLlmInput {
                    num_ctx: Some(MAX_NUM_CTX),
                    ..sample_input()
                },
                true,
            ),
            (
                "context above maximum",
                LocalLlmInput {
                    num_ctx: Some(MAX_NUM_CTX + 1),
                    ..sample_input()
                },
                false,
            ),
            (
                "no context",
                LocalLlmInput {
                    num_ctx: None,
                    ..sample_input()
                },
                true,
            ),
        ];

        for (name, input, expected_ok) in cases {
            match validate(&input) {
                Ok(()) => assert!(expected_ok, "{name} should have been rejected"),
                Err(AppError::Validation(message)) => {
                    assert!(!expected_ok, "{name} should have been accepted");
                    assert!(!message.is_empty(), "{name} needs a user-facing sentence");
                }
                Err(other) => panic!("{name} produced a non-validation error: {other:?}"),
            }
        }
    }

    #[test]
    fn serialises_the_request_body_with_exact_fields() {
        let body = chat_body(&sample_input());

        let mut keys: Vec<&str> = body
            .as_object()
            .expect("the body is an object")
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "format",
                "keep_alive",
                "messages",
                "model",
                "options",
                "stream",
                "think"
            ]
        );

        assert_eq!(
            body,
            json!({
                "model": "llama3.2:3b",
                "messages": [
                    { "role": "system", "content": "You are a careful reader." },
                    { "role": "user", "content": "Summarise the paper." },
                ],
                "stream": false,
                "format": "json",
                "think": false,
                "keep_alive": "5m",
                "options": {
                    "temperature": 0.5,
                    "num_ctx": 8_192,
                    "num_predict": 4_096,
                    "seed": 42,
                },
            })
        );
    }

    #[test]
    fn defaults_the_context_window_when_the_request_omits_it() {
        let body = chat_body(&LocalLlmInput {
            num_ctx: None,
            ..sample_input()
        });

        assert_eq!(body["options"]["num_ctx"], 8_192);
    }

    #[test]
    fn parses_the_tags_body_preferring_name_and_deduplicating() {
        let body = json!({
            "models": [
                { "name": "b:1", "model": "b:1" },
                { "model": "a:1" },
                { "name": "b:1" },
                { "name": "" },
                { "name": "c:1" }
            ]
        });
        let tags: TagsResponse =
            serde_json::from_value(body.clone()).expect("the fixture should deserialise");

        assert_eq!(
            tags.model_names(),
            vec!["a:1".to_string(), "b:1".to_string(), "c:1".to_string()]
        );
        assert_eq!(
            model_names_from_tags(&body.to_string()),
            Some(vec![
                "a:1".to_string(),
                "b:1".to_string(),
                "c:1".to_string()
            ])
        );
        assert_eq!(model_names_from_tags("{ not json"), None);
    }

    #[test]
    fn parses_a_chat_body_into_an_ok_outcome() {
        let body: ChatResponse = serde_json::from_value(json!({
            "model": "llama3.2:3b",
            "created_at": "2026-11-22T10:00:00Z",
            "message": { "role": "assistant", "content": "{\"claims\":[]}" },
            "done": true,
            "done_reason": "stop",
            "prompt_eval_count": 1_234,
            "eval_count": 88
        }))
        .expect("the fixture should deserialise");

        assert_eq!(
            body.into_outcome(),
            Some(LocalLlmOutcome::Ok {
                text: "{\"claims\":[]}".to_string(),
                usage: LocalLlmUsage {
                    input_tokens: 1_234,
                    output_tokens: 88,
                },
                finish_reason: FinishReason::Stop,
            })
        );
    }

    #[test]
    fn maps_a_missing_message_or_unknown_finish_reason() {
        let stopped: ChatResponse = serde_json::from_value(json!({
            "message": { "content": "text" },
            "done_reason": "length"
        }))
        .expect("the fixture should deserialise");
        assert_eq!(
            stopped.into_outcome(),
            Some(LocalLlmOutcome::Ok {
                text: "text".to_string(),
                usage: LocalLlmUsage {
                    input_tokens: 0,
                    output_tokens: 0,
                },
                finish_reason: FinishReason::Length,
            })
        );

        let unknown: ChatResponse = serde_json::from_value(json!({
            "message": { "content": "text" },
            "done_reason": "cancelled"
        }))
        .expect("the fixture should deserialise");
        assert_eq!(
            unknown.into_outcome().map(|outcome| match outcome {
                LocalLlmOutcome::Ok { finish_reason, .. } => finish_reason,
                _ => panic!("expected an ok outcome"),
            }),
            Some(FinishReason::Other)
        );

        let empty: ChatResponse = serde_json::from_value(json!({ "done": true }))
            .expect("the fixture should deserialise");
        assert_eq!(empty.into_outcome(), None);
    }

    #[test]
    fn maps_404_to_a_missing_model_and_500_to_upstream() {
        assert_eq!(
            http_failure(reqwest::StatusCode::NOT_FOUND, "llama3.2:3b"),
            LocalLlmOutcome::Unavailable {
                reason: UnavailableReason::ModelMissing,
                message: "Model llama3.2:3b is not installed. Run: ollama pull llama3.2:3b"
                    .to_string(),
                model: "llama3.2:3b".to_string(),
            }
        );

        let server_error = http_failure(reqwest::StatusCode::INTERNAL_SERVER_ERROR, "llama3.2:3b");
        let LocalLlmOutcome::Failed { reason, message } = server_error else {
            panic!("a 500 must be failed/upstream");
        };
        assert_eq!(reason, FailedReason::Upstream);
        assert!(
            message.contains("HTTP 500"),
            "message names the status: {message}"
        );
    }

    #[test]
    fn serialises_each_outcome_shape_in_camel_case() {
        let ok = LocalLlmOutcome::Ok {
            text: "hello".to_string(),
            usage: LocalLlmUsage {
                input_tokens: 1,
                output_tokens: 2,
            },
            finish_reason: FinishReason::Stop,
        };
        assert_eq!(
            serde_json::to_value(ok).expect("the outcome should serialise"),
            json!({
                "status": "ok",
                "text": "hello",
                "usage": { "inputTokens": 1, "outputTokens": 2 },
                "finishReason": "stop"
            })
        );

        let unavailable = LocalLlmOutcome::Unavailable {
            reason: UnavailableReason::NotRunning,
            message: "Ollama is not running.".to_string(),
            model: "llama3.2:3b".to_string(),
        };
        assert_eq!(
            serde_json::to_value(unavailable).expect("the outcome should serialise"),
            json!({
                "status": "unavailable",
                "reason": "notRunning",
                "message": "Ollama is not running.",
                "model": "llama3.2:3b"
            })
        );

        let missing = LocalLlmOutcome::Unavailable {
            reason: UnavailableReason::ModelMissing,
            message: "Model x is not installed.".to_string(),
            model: "x".to_string(),
        };
        assert_eq!(
            serde_json::to_value(missing).expect("the outcome should serialise")["reason"],
            "modelMissing"
        );

        let failed = LocalLlmOutcome::Failed {
            reason: FailedReason::Timeout,
            message: "Too slow.".to_string(),
        };
        assert_eq!(
            serde_json::to_value(failed).expect("the outcome should serialise"),
            json!({
                "status": "failed",
                "reason": "timeout",
                "message": "Too slow."
            })
        );

        let upstream = LocalLlmOutcome::Failed {
            reason: FailedReason::Upstream,
            message: "HTTP 500.".to_string(),
        };
        assert_eq!(
            serde_json::to_value(upstream).expect("the outcome should serialise")["reason"],
            "upstream"
        );
    }

    #[test]
    fn serialises_the_status_and_input_contracts() {
        let status = LocalLlmStatus {
            running: true,
            models: vec!["llama3.2:3b".to_string()],
            endpoint: DEFAULT_ENDPOINT.to_string(),
        };
        assert_eq!(
            serde_json::to_value(status).expect("the status should serialise"),
            json!({
                "running": true,
                "models": ["llama3.2:3b"],
                "endpoint": "http://127.0.0.1:11434"
            })
        );

        let input: LocalLlmInput = serde_json::from_value(json!({
            "model": "llama3.2:3b",
            "system": "system",
            "user": "user",
            "maxOutputTokens": 2_048,
            "temperature": 0.1,
            "numCtx": 4_096
        }))
        .expect("the input should deserialise from camelCase");
        assert_eq!(input.max_output_tokens, 2_048);
        assert_eq!(input.num_ctx, Some(4_096));

        let without_context: LocalLlmInput = serde_json::from_value(json!({
            "model": "llama3.2:3b",
            "system": "system",
            "user": "user",
            "maxOutputTokens": 2_048,
            "temperature": 0.1
        }))
        .expect("numCtx is optional");
        assert_eq!(without_context.num_ctx, None);
    }
}
