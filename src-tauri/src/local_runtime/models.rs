//! Model downloads for the private Ollama server.
//!
//! A pull is a streaming `POST {endpoint}/api/pull`; Ollama answers with one
//! JSON object per line (NDJSON) carrying a status and, for downloads, byte
//! counters. The work runs on a dedicated thread and publishes progress in a
//! process-wide state that the command layer polls, mirroring the runtime
//! installer in [`super`].
//!
//! Nothing here includes a response body, an endpoint, or prompt text in a
//! user-facing message: failures are fixed sentences, and the body's own
//! `error` text is deliberately discarded.

use std::io::{BufRead, BufReader};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::json;

use super::service::{self, LocalServiceMode};
use crate::local_llm::is_model_tag;

/// A pull can move gigabytes, so the whole request gets a generous ceiling.
const PULL_TIMEOUT: Duration = Duration::from_secs(60 * 60);
/// Same bound as a completion request: an Ollama tag is short.
const MAX_MODEL_CHARS: usize = 200;

const RUNTIME_MISSING: &str = "Download the local model runtime first.";
const PULL_FAILED: &str =
    "The model could not be downloaded. Check your connection and free disk space, then try again.";
const INVALID_MODEL: &str =
    "The model name must be 1 to 200 characters of letters, digits, and . _ : / -.";

/// Where a model download stands. Serialised lowercase.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LocalModelPhase {
    Idle,
    Pulling,
    Ready,
    Failed,
    Cancelled,
}

/// Progress published to the renderer.
///
/// `completed` and `total` are bytes from the pull stream and advance while the
/// phase is `pulling`; a terminal state may carry the last values or zero.
/// `message` is a fixed user-facing sentence and is present only on `failed`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalModelState {
    pub phase: LocalModelPhase,
    pub model: String,
    pub completed: u64,
    pub total: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

impl LocalModelState {
    fn idle() -> Self {
        Self {
            phase: LocalModelPhase::Idle,
            model: String::new(),
            completed: 0,
            total: 0,
            message: None,
        }
    }

    fn pulling(model: &str) -> Self {
        Self {
            phase: LocalModelPhase::Pulling,
            model: model.to_string(),
            completed: 0,
            total: 0,
            message: None,
        }
    }

    fn failed(model: &str, message: &str) -> Self {
        Self {
            phase: LocalModelPhase::Failed,
            model: model.to_string(),
            completed: 0,
            total: 0,
            message: Some(message.to_string()),
        }
    }

    fn cancelled(model: &str) -> Self {
        Self {
            phase: LocalModelPhase::Cancelled,
            model: model.to_string(),
            completed: 0,
            total: 0,
            message: None,
        }
    }
}

impl Default for LocalModelState {
    fn default() -> Self {
        Self::idle()
    }
}

/// Why a worker stopped short of success. Only the variant is used; messages
/// are fixed at the edge so no upstream text escapes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PullError {
    Cancelled,
    NotInstalled,
    Failed,
}

/// One NDJSON line of an `/api/pull` stream. Unknown fields are ignored.
#[derive(Debug, Default, Deserialize)]
struct PullEvent {
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    completed: Option<u64>,
    #[serde(default)]
    total: Option<u64>,
    #[serde(default)]
    error: Option<String>,
}

static STATE: OnceLock<Mutex<LocalModelState>> = OnceLock::new();
static CANCEL: AtomicBool = AtomicBool::new(false);
/// True while a worker thread owns the pull; prevents a second worker.
static ACTIVE: AtomicBool = AtomicBool::new(false);

fn state_lock() -> MutexGuard<'static, LocalModelState> {
    STATE
        .get_or_init(|| Mutex::new(LocalModelState::idle()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn set_state(next: LocalModelState) {
    *state_lock() = next;
}

/// A copy of the current progress, safe to call from a command at any time.
pub fn state() -> LocalModelState {
    state_lock().clone()
}

/// Asks the active worker to stop. The worker observes the flag between lines
/// and publishes `cancelled`; with no worker it is a no-op for the next pull,
/// which clears the flag before starting.
pub fn cancel() -> LocalModelState {
    CANCEL.store(true, Ordering::SeqCst);
    state()
}

/// Marks a worker active, or reports that one already runs. Kept separate so a
/// test can exercise the idempotence guard without starting a real pull.
fn begin_pull() -> bool {
    ACTIVE
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_ok()
}

fn end_pull() {
    ACTIVE.store(false, Ordering::SeqCst);
}

/// Starts a model download, or returns the current state when one is already
/// running. Idempotent: a second call never starts a second thread.
pub fn pull(data_dir: &Path, model: &str) -> LocalModelState {
    if !begin_pull() {
        return state();
    }

    let owned = model.to_string();
    if !valid_model(&owned) {
        let failed = LocalModelState::failed(&owned, INVALID_MODEL);
        set_state(failed.clone());
        end_pull();
        return failed;
    }

    CANCEL.store(false, Ordering::SeqCst);
    let initial = LocalModelState::pulling(&owned);
    set_state(initial.clone());

    let owned_dir = data_dir.to_path_buf();
    let thread_model = owned.clone();
    let spawned = std::thread::Builder::new()
        .name("local-model-pull".to_string())
        .spawn(move || run_pull(&owned_dir, &thread_model));

    if spawned.is_err() {
        end_pull();
        let failed = LocalModelState::failed(&owned, PULL_FAILED);
        set_state(failed.clone());
        return failed;
    }

    initial
}

fn valid_model(model: &str) -> bool {
    (1..=MAX_MODEL_CHARS).contains(&model.chars().count()) && is_model_tag(model)
}

/// Runs on the worker thread and always publishes a terminal state.
fn run_pull(data_dir: &Path, model: &str) {
    let next = match pull_worker(data_dir, model) {
        // The success line already published `ready`.
        Ok(()) => None,
        Err(PullError::Cancelled) => Some(LocalModelState::cancelled(model)),
        Err(PullError::NotInstalled) => Some(LocalModelState::failed(model, RUNTIME_MISSING)),
        Err(PullError::Failed) => Some(LocalModelState::failed(model, PULL_FAILED)),
    };

    if let Some(next) = next {
        set_state(next);
    }
    end_pull();
}

fn pull_worker(data_dir: &Path, model: &str) -> Result<(), PullError> {
    let status = service::ensure_started(data_dir).map_err(|_| PullError::Failed)?;
    if status.mode == LocalServiceMode::NotInstalled {
        return Err(PullError::NotInstalled);
    }

    let client = reqwest::blocking::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(PULL_TIMEOUT)
        .build()
        .map_err(|_| PullError::Failed)?;

    let response = client
        .post(format!("{}/api/pull", status.endpoint))
        .header(reqwest::header::CONTENT_TYPE, "application/json")
        .body(json!({ "model": model, "stream": true }).to_string())
        .send()
        .map_err(|_| PullError::Failed)?;
    if !response.status().is_success() {
        return Err(PullError::Failed);
    }

    let reader = BufReader::new(response);
    for line in reader.lines() {
        if CANCEL.load(Ordering::SeqCst) {
            return Err(PullError::Cancelled);
        }
        let line = line.map_err(|_| PullError::Failed)?;
        let finished = {
            let mut current = state_lock();
            apply_line(&mut current, &line)
        };
        if finished {
            return Ok(());
        }
    }

    // A stream that ends without `success` is a failed pull, not a ready model.
    if CANCEL.load(Ordering::SeqCst) {
        Err(PullError::Cancelled)
    } else {
        Err(PullError::Failed)
    }
}

/// Applies one NDJSON line to `state` and reports whether the stream finished.
///
/// Pure, so a test can feed a fixture string without a server. A malformed or
/// empty line changes nothing; progress only advances while `pulling`, so a late
/// line cannot regress a terminal state.
fn apply_line(state: &mut LocalModelState, line: &str) -> bool {
    let Ok(event) = serde_json::from_str::<PullEvent>(line) else {
        return false;
    };

    if event.error.is_some() {
        // The body may name a host or an internal detail; use the fixed sentence.
        state.phase = LocalModelPhase::Failed;
        state.message = Some(PULL_FAILED.to_string());
        return true;
    }

    if event.status.as_deref() == Some("success") {
        state.phase = LocalModelPhase::Ready;
        state.message = None;
        return true;
    }

    if state.phase == LocalModelPhase::Pulling {
        if let Some(completed) = event.completed {
            state.completed = completed;
        }
        if let Some(total) = event.total {
            state.total = total;
        }
    }

    false
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::sync::Mutex as StdMutex;

    use crate::testing::TempDir;

    /// Tests that touch the process-wide model state take this lock.
    static MODEL_LOCK: StdMutex<()> = StdMutex::new(());

    fn lock() -> MutexGuard<'static, ()> {
        MODEL_LOCK.lock().unwrap_or_else(|error| error.into_inner())
    }

    #[test]
    fn accepts_only_short_model_tags() {
        let at_limit = "a".repeat(MAX_MODEL_CHARS);
        let over_limit = "a".repeat(MAX_MODEL_CHARS + 1);

        for valid in [
            "llama3.2:3b",
            "a",
            "library/llama3.2:3b",
            "qwen3:4b",
            "gemma3:4b",
            at_limit.as_str(),
        ] {
            assert!(valid_model(valid), "rejected {valid:?}");
        }

        for invalid in [
            "",
            " ",
            "llama 3",
            ".llama",
            "-llama",
            ":llama",
            "/llama",
            "llama\n3",
            over_limit.as_str(),
        ] {
            assert!(!valid_model(invalid), "accepted {invalid:?}");
        }
    }

    #[test]
    fn applies_progress_lines_then_success() {
        let mut state = LocalModelState::pulling("llama3.2:3b");

        assert!(!apply_line(&mut state, r#"{"status":"pulling manifest"}"#));
        assert_eq!(state.completed, 0);
        assert_eq!(state.total, 0);

        assert!(!apply_line(
            &mut state,
            r#"{"status":"downloading","digest":"sha256:abc","completed":1024,"total":4096}"#
        ));
        assert_eq!(state.completed, 1_024);
        assert_eq!(state.total, 4_096);
        assert_eq!(state.phase, LocalModelPhase::Pulling);

        assert!(!apply_line(
            &mut state,
            r#"{"status":"downloading","completed":4096,"total":4096}"#
        ));
        assert_eq!(state.completed, 4_096);

        assert!(apply_line(&mut state, r#"{"status":"success"}"#));
        assert_eq!(state.phase, LocalModelPhase::Ready);
        assert!(state.message.is_none());
        assert_eq!(state.model, "llama3.2:3b");
    }

    #[test]
    fn an_error_line_fails_with_the_fixed_sentence() {
        let mut state = LocalModelState::pulling("llama3.2:3b");

        assert!(apply_line(
            &mut state,
            r#"{"error":"dial tcp 10.0.0.1:443: connection refused"}"#
        ));
        assert_eq!(state.phase, LocalModelPhase::Failed);
        assert_eq!(state.message.as_deref(), Some(PULL_FAILED));
        assert!(
            !state
                .message
                .as_deref()
                .unwrap_or_default()
                .contains("10.0.0.1"),
            "the body's error text must never reach the message"
        );
    }

    #[test]
    fn a_malformed_line_leaves_the_state_alone() {
        let mut state = LocalModelState::pulling("llama3.2:3b");
        apply_line(&mut state, r#"{"completed":10,"total":20}"#);
        let before = state.clone();

        assert!(!apply_line(&mut state, "{ not json"));
        assert!(!apply_line(&mut state, ""));
        assert!(!apply_line(&mut state, r#"{"status":42}"#));
        assert_eq!(state, before);
    }

    #[test]
    fn progress_does_not_regress_a_terminal_state() {
        let mut state = LocalModelState::pulling("llama3.2:3b");
        apply_line(&mut state, r#"{"completed":10,"total":20}"#);
        assert!(apply_line(&mut state, r#"{"status":"success"}"#));

        assert!(!apply_line(
            &mut state,
            r#"{"status":"downloading","completed":1,"total":20}"#
        ));
        assert_eq!(state.phase, LocalModelPhase::Ready);
        assert_eq!(state.completed, 10);
    }

    #[test]
    fn a_cancelled_pull_publishes_the_cancelled_phase() {
        let cancelled = LocalModelState::cancelled("llama3.2:3b");
        assert_eq!(cancelled.phase, LocalModelPhase::Cancelled);
        assert_eq!(cancelled.model, "llama3.2:3b");
        assert!(cancelled.message.is_none());
    }

    #[test]
    fn cancel_sets_the_flag_the_next_pull_clears() {
        let _guard = lock();

        CANCEL.store(false, Ordering::SeqCst);
        let _ = cancel();
        assert!(CANCEL.load(Ordering::SeqCst));
        CANCEL.store(false, Ordering::SeqCst);
        assert!(!CANCEL.load(Ordering::SeqCst));
    }

    #[test]
    fn guards_against_a_second_worker() {
        let _guard = lock();

        end_pull();
        assert!(begin_pull(), "the first pull should own the worker slot");
        assert!(!begin_pull(), "a second pull must not start another worker");
        end_pull();
        assert!(begin_pull(), "the slot is reusable after the worker ends");
        end_pull();
    }

    #[test]
    fn an_invalid_model_fails_without_starting_a_worker() {
        let _guard = lock();
        end_pull();
        let temp = TempDir::new("model-invalid");

        let state = pull(temp.path(), "not a tag");

        assert_eq!(state.phase, LocalModelPhase::Failed);
        assert_eq!(state.message.as_deref(), Some(INVALID_MODEL));
        assert!(!ACTIVE.load(Ordering::SeqCst));
    }

    #[test]
    fn serialises_every_phase_and_the_optional_message() {
        let idle = LocalModelState::idle();
        assert_eq!(
            serde_json::to_value(idle).expect("the state should serialise"),
            json!({
                "phase": "idle",
                "model": "",
                "completed": 0,
                "total": 0,
            })
        );

        let pulling = LocalModelState::pulling("llama3.2:3b");
        assert_eq!(
            serde_json::to_value(pulling).expect("the state should serialise"),
            json!({
                "phase": "pulling",
                "model": "llama3.2:3b",
                "completed": 0,
                "total": 0,
            })
        );

        let mut ready = LocalModelState::pulling("llama3.2:3b");
        apply_line(&mut ready, r#"{"completed":5,"total":10}"#);
        apply_line(&mut ready, r#"{"status":"success"}"#);
        assert_eq!(
            serde_json::to_value(ready).expect("the state should serialise"),
            json!({
                "phase": "ready",
                "model": "llama3.2:3b",
                "completed": 5,
                "total": 10,
            })
        );

        let failed = LocalModelState::failed("llama3.2:3b", PULL_FAILED);
        assert_eq!(
            serde_json::to_value(failed).expect("the state should serialise"),
            json!({
                "phase": "failed",
                "model": "llama3.2:3b",
                "completed": 0,
                "total": 0,
                "message": PULL_FAILED,
            })
        );

        let cancelled = LocalModelState::cancelled("llama3.2:3b");
        let value = serde_json::to_value(cancelled).expect("the state should serialise");
        assert_eq!(value["phase"], "cancelled");
        assert!(value.get("message").is_none());
    }
}
