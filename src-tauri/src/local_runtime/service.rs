//! The private Ollama server: endpoint resolution, start, health, and stop.
//!
//! The app ships its own runtime for every supported platform (see
//! [`super::ollama_exe`]), so a user needs no separate Ollama install. On the
//! first local use [`ensure_started`] prefers a server the user already runs on
//! `127.0.0.1:11434`; otherwise it spawns the bundled runtime on a private
//! loopback port, with its models under `<data dir>/models`. The managed child
//! is the platform's `ollama` binary (Windows `ollama.exe`).
//!
//! The server is process-global and outlives individual commands: the child
//! handle is kept for the life of the app and killed on exit. Probes are short
//! because a listing answers in milliseconds; starting is the slow path and the
//! command layer runs it on Tauri's blocking pool.
//!
//! Nothing here reads prompt text. Errors are fixed user-facing sentences, and a
//! probe only parses model names from `/api/tags`.

use std::io;
use std::net::TcpListener;
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::Child;
use std::process::{Command, Stdio};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::Duration;
use std::time::Instant;

use serde::Serialize;
use thiserror::Error;

use super::{installed_version, ollama_exe, OLLAMA_VERSION};
use crate::local_llm::{model_names_from_tags, DEFAULT_ENDPOINT};

/// Ports tried, in order, for the private server. They start just above
/// Ollama's default so an existing install is never shadowed.
pub const PREFERRED_PORTS: [u16; 11] = [
    11435, 11436, 11437, 11438, 11439, 11440, 11441, 11442, 11443, 11444, 11445,
];

/// Directory under the data dir that holds downloaded model blobs.
const MODELS_DIR: &str = "models";
/// The only address a managed server is bound to.
const HOST: &str = "127.0.0.1";
/// `/api/tags` budget for health checks; a listing is local and small.
const PROBE_TIMEOUT: Duration = Duration::from_millis(700);
/// How long a freshly spawned server has to answer a listing.
const START_TIMEOUT: Duration = Duration::from_secs(30);
/// Poll interval while the server warms up.
const START_STEP: Duration = Duration::from_millis(250);

const START_FAILED: &str = "The local model server did not start. Try again, or check that another program is not using the port.";

/// Which server the app resolved.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum LocalServiceMode {
    /// A server the user runs on the default port; the app did not start it.
    External,
    /// The app's own child process on a private port.
    Managed,
    /// No endpoint: the runtime has not been downloaded yet.
    NotInstalled,
}

/// Where the local server stands, as the settings screen shows it.
///
/// `endpoint` is an empty string only when `mode` is `notInstalled`. `version`
/// is present only for a managed server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalServiceStatus {
    pub mode: LocalServiceMode,
    pub endpoint: String,
    pub running: bool,
    pub models: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

impl LocalServiceStatus {
    fn not_installed() -> Self {
        Self {
            mode: LocalServiceMode::NotInstalled,
            endpoint: String::new(),
            running: false,
            models: Vec::new(),
            version: None,
        }
    }

    fn external(endpoint: &str, models: Vec<String>) -> Self {
        Self {
            mode: LocalServiceMode::External,
            endpoint: endpoint.to_string(),
            running: true,
            models,
            version: None,
        }
    }

    fn managed(endpoint: &str, models: Vec<String>, version: &str) -> Self {
        Self {
            mode: LocalServiceMode::Managed,
            endpoint: endpoint.to_string(),
            running: true,
            models,
            version: Some(version.to_string()),
        }
    }
}

/// The child the app started. Dropped only by [`stop`].
pub struct RunningService {
    child: Child,
    endpoint: String,
    version: String,
}

static RUNNING: OnceLock<Mutex<Option<RunningService>>> = OnceLock::new();
/// Serialises start and stop, so two commands never spawn two servers.
static START_LOCK: Mutex<()> = Mutex::new(());
/// The blocking client shared by probes. Built lazily; a build failure is `None`.
static PROBE_CLIENT: OnceLock<Option<reqwest::blocking::Client>> = OnceLock::new();

fn running_lock() -> MutexGuard<'static, Option<RunningService>> {
    RUNNING
        .get_or_init(|| Mutex::new(None))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn start_lock() -> MutexGuard<'static, ()> {
    START_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Why a server could not be started. Messages are fixed user-facing sentences.
#[derive(Debug, Error)]
pub enum ServiceError {
    #[error("the local model server did not answer in time")]
    Timeout,
    #[error(transparent)]
    Io(#[from] io::Error),
}

impl ServiceError {
    /// A short actionable sentence for the renderer. Never a path or a body.
    pub fn user_message(&self) -> &'static str {
        match self {
            Self::Timeout | Self::Io(_) => START_FAILED,
        }
    }
}

/// Makes a server available and returns the resolved endpoint.
///
/// Order: a healthy managed child, then an existing server on the default port,
/// then the pinned runtime on a private port. Blocking; call it off the UI
/// thread. `Ok(notInstalled)` means the runtime must be downloaded first.
pub fn ensure_started(data_dir: &Path) -> Result<LocalServiceStatus, ServiceError> {
    let _start = start_lock();

    if let Some(status) = managed_status() {
        return Ok(status);
    }

    // Only an exited child reaches this point: a live one reports a managed
    // status even when the probe missed, so it is never replaced here.
    let _ = stop_running();

    if let Some(models) = probe_models(DEFAULT_ENDPOINT) {
        return Ok(LocalServiceStatus::external(DEFAULT_ENDPOINT, models));
    }

    start_managed(data_dir)
}

/// The current state without starting anything: managed health, else an external
/// probe, else `notInstalled`.
pub fn status() -> LocalServiceStatus {
    if let Some(status) = managed_status() {
        return status;
    }
    if let Some(models) = probe_models(DEFAULT_ENDPOINT) {
        return LocalServiceStatus::external(DEFAULT_ENDPOINT, models);
    }
    LocalServiceStatus::not_installed()
}

/// Stops the managed child, if any. Safe to call twice and from any thread.
pub fn stop() {
    let _start = start_lock();
    let _ = stop_running();
}

/// The endpoint the managed child listens on, when it is alive.
///
/// `None` before a start, after a stop, or when the child exited. The LLM client
/// resolves its endpoint through this and [`ensure_started`].
pub fn active_endpoint() -> Option<String> {
    let mut guard = running_lock();
    let service = guard.as_mut()?;
    if !matches!(service.child.try_wait(), Ok(None)) {
        return None;
    }
    Some(service.endpoint.clone())
}

/// The managed child's status when it is alive.
///
/// The `/api/tags` probe is not authoritative for liveness: a live server can
/// miss a short probe while it loads a model, or while it is otherwise busy.
/// Only `try_wait` decides, and an exited child is reaped there. A live child
/// whose probe misses reports an empty model list rather than being replaced.
fn managed_status() -> Option<LocalServiceStatus> {
    let (endpoint, version) = {
        let mut guard = running_lock();
        let service = guard.as_mut()?;
        // `try_wait` reaps a child that has exited; a live child is `Ok(None)`.
        if !matches!(service.child.try_wait(), Ok(None)) {
            return None;
        }
        (service.endpoint.clone(), service.version.clone())
    };

    let models = probe_models(&endpoint).unwrap_or_default();
    Some(LocalServiceStatus::managed(&endpoint, models, &version))
}

/// Takes the child out of the global slot, kills it, and reaps it.
fn stop_running() -> Option<RunningService> {
    let mut service = running_lock().take()?;
    let _ = service.child.kill();
    let _ = service.child.wait();
    Some(service)
}

/// Starts the pinned runtime, or reports that it is not installed.
fn start_managed(data_dir: &Path) -> Result<LocalServiceStatus, ServiceError> {
    let Some(exe) = ollama_exe(data_dir) else {
        return Ok(LocalServiceStatus::not_installed());
    };
    let version = installed_version(data_dir).unwrap_or_else(|| OLLAMA_VERSION.to_string());
    let models_dir = data_dir.join(MODELS_DIR);
    std::fs::create_dir_all(&models_dir)?;

    let port = choose_port()?;
    let endpoint = endpoint_for(port);
    let mut child = spawn_server(&exe, &models_dir, port)?;

    match wait_for_server(&endpoint, &mut child) {
        Some(models) => {
            *running_lock() = Some(RunningService {
                child,
                endpoint: endpoint.clone(),
                version: version.clone(),
            });
            Ok(LocalServiceStatus::managed(&endpoint, models, &version))
        }
        None => {
            let _ = child.kill();
            let _ = child.wait();
            Err(ServiceError::Timeout)
        }
    }
}

/// The private server's environment. Split out so a test can pin every value.
fn environment(port: u16, models_dir: &Path) -> Vec<(String, String)> {
    vec![
        ("OLLAMA_HOST".to_string(), format!("{HOST}:{port}")),
        (
            "OLLAMA_MODELS".to_string(),
            models_dir.to_string_lossy().into_owned(),
        ),
        ("OLLAMA_NO_CLOUD".to_string(), "1".to_string()),
        ("OLLAMA_CONTEXT_LENGTH".to_string(), "8192".to_string()),
        ("OLLAMA_KEEP_ALIVE".to_string(), "5m".to_string()),
        ("OLLAMA_MAX_LOADED_MODELS".to_string(), "1".to_string()),
        ("OLLAMA_NUM_PARALLEL".to_string(), "1".to_string()),
    ]
}

/// The first preferred port the checker accepts, or `None` when all are taken.
fn preferred_port(is_free: impl Fn(u16) -> bool) -> Option<u16> {
    PREFERRED_PORTS.into_iter().find(|port| is_free(*port))
}

fn endpoint_for(port: u16) -> String {
    format!("http://{HOST}:{port}")
}

/// A private port: a preferred one when bindable, else one the OS assigns.
fn choose_port() -> io::Result<u16> {
    // The listener is dropped before the server binds; the check only rules out
    // an address another process already owns.
    if let Some(port) = preferred_port(|port| TcpListener::bind((HOST, port)).is_ok()) {
        return Ok(port);
    }

    let listener = TcpListener::bind((HOST, 0))?;
    let port = listener.local_addr()?.port();
    drop(listener);
    Ok(port)
}

/// Spawns the bundled runtime's `ollama serve` for the private endpoint.
fn spawn_server(exe: &Path, models_dir: &Path, port: u16) -> Result<Child, ServiceError> {
    // Windows: never flash a console window for the background server.
    #[cfg(windows)]
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let mut command = Command::new(exe);
    command.arg("serve");
    if let Some(parent) = exe.parent() {
        command.current_dir(parent);
    }
    for (key, value) in environment(port, models_dir) {
        command.env(key, value);
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW);

    Ok(command.spawn()?)
}

/// Polls `/api/tags` until the server answers or the child exits/times out.
fn wait_for_server(endpoint: &str, child: &mut Child) -> Option<Vec<String>> {
    let deadline = Instant::now() + START_TIMEOUT;
    loop {
        if let Some(models) = probe_models(endpoint) {
            return Some(models);
        }
        // A child that has already exited cannot recover.
        if !matches!(child.try_wait(), Ok(None)) {
            return None;
        }
        if Instant::now() >= deadline {
            return None;
        }
        std::thread::sleep(START_STEP);
    }
}

/// One `GET /api/tags`. An unreachable or unreadable server is `None`.
fn probe_models(endpoint: &str) -> Option<Vec<String>> {
    let client = PROBE_CLIENT.get_or_init(|| {
        reqwest::blocking::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(PROBE_TIMEOUT)
            .build()
            .ok()
    });
    let response = client
        .as_ref()?
        .get(format!("{endpoint}/api/tags"))
        .send()
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    model_names_from_tags(&response.text().ok()?)
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::sync::Mutex as StdMutex;

    /// Tests that touch the process-wide service take this lock.
    static SERVICE_LOCK: StdMutex<()> = StdMutex::new(());

    /// A process that stays alive until it is killed, without a shell.
    #[cfg(windows)]
    fn long_running_process() -> Command {
        let mut command = Command::new("cmd");
        command.args(["/C", "ping -n 60 127.0.0.1"]);
        command
    }

    #[cfg(not(windows))]
    fn long_running_process() -> Command {
        let mut command = Command::new("sleep");
        command.arg("60");
        command
    }

    /// A process that exits at once.
    #[cfg(windows)]
    fn short_lived_process() -> Command {
        let mut command = Command::new("cmd");
        command.args(["/C", "exit 0"]);
        command
    }

    #[cfg(not(windows))]
    fn short_lived_process() -> Command {
        Command::new("true")
    }

    #[test]
    fn builds_the_managed_environment_map() {
        let models = Path::new("C:/researchSpace/models");
        assert_eq!(
            environment(11435, models),
            vec![
                ("OLLAMA_HOST".to_string(), "127.0.0.1:11435".to_string()),
                (
                    "OLLAMA_MODELS".to_string(),
                    "C:/researchSpace/models".to_string()
                ),
                ("OLLAMA_NO_CLOUD".to_string(), "1".to_string()),
                ("OLLAMA_CONTEXT_LENGTH".to_string(), "8192".to_string()),
                ("OLLAMA_KEEP_ALIVE".to_string(), "5m".to_string()),
                ("OLLAMA_MAX_LOADED_MODELS".to_string(), "1".to_string()),
                ("OLLAMA_NUM_PARALLEL".to_string(), "1".to_string()),
            ]
        );
    }

    #[test]
    fn prefers_the_first_bindable_private_port() {
        assert_eq!(PREFERRED_PORTS.len(), 11);
        assert_eq!(PREFERRED_PORTS[0], 11435);
        assert!(
            PREFERRED_PORTS.iter().all(|port| *port > 11434),
            "a private port must never shadow the default"
        );

        assert_eq!(preferred_port(|_| true), Some(11435));
        assert_eq!(preferred_port(|port| port != 11435), Some(11436));
        assert_eq!(preferred_port(|port| port >= 11440), Some(11440));
        assert_eq!(preferred_port(|port| port == 11445), Some(11445));
        assert_eq!(preferred_port(|_| false), None);
    }

    #[test]
    fn composes_loopback_endpoints() {
        assert_eq!(endpoint_for(11435), "http://127.0.0.1:11435");
        assert_eq!(endpoint_for(65535), "http://127.0.0.1:65535");
    }

    #[test]
    fn serialises_the_status_contract_in_camel_case() {
        let managed = LocalServiceStatus::managed(
            "http://127.0.0.1:11435",
            vec!["llama3.2:3b".to_string(), "qwen2.5:3b".to_string()],
            crate::local_runtime::OLLAMA_VERSION,
        );
        assert_eq!(
            serde_json::to_value(managed).expect("the status should serialise"),
            serde_json::json!({
                "mode": "managed",
                "endpoint": "http://127.0.0.1:11435",
                "running": true,
                "models": ["llama3.2:3b", "qwen2.5:3b"],
                "version": crate::local_runtime::OLLAMA_VERSION,
            })
        );

        let external = LocalServiceStatus::external(DEFAULT_ENDPOINT, Vec::new());
        assert_eq!(
            serde_json::to_value(external).expect("the status should serialise"),
            serde_json::json!({
                "mode": "external",
                "endpoint": "http://127.0.0.1:11434",
                "running": true,
                "models": [],
            })
        );

        let missing = LocalServiceStatus::not_installed();
        let value = serde_json::to_value(missing).expect("the status should serialise");
        assert_eq!(
            value,
            serde_json::json!({
                "mode": "notInstalled",
                "endpoint": "",
                "running": false,
                "models": [],
            })
        );
        assert!(value.get("version").is_none());
    }

    #[test]
    fn stop_is_a_no_op_when_nothing_runs() {
        let _guard = SERVICE_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());

        assert!(stop_running().is_none());
        stop();
        stop();

        assert_eq!(active_endpoint(), None);
    }

    #[test]
    fn a_live_child_survives_a_missed_probe() {
        let _guard = SERVICE_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());

        // A process that stays alive, with an endpoint nothing listens on, so
        // the `/api/tags` probe is guaranteed to miss.
        let child = long_running_process()
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("a dummy long-running process should start");

        *running_lock() = Some(RunningService {
            child,
            endpoint: "http://127.0.0.1:65535".to_string(),
            version: "test".to_string(),
        });

        let managed = managed_status().expect("a live child must stay managed on a probe miss");
        assert_eq!(managed.mode, LocalServiceMode::Managed);
        assert!(managed.running);
        assert_eq!(managed.endpoint, "http://127.0.0.1:65535");
        assert!(
            managed.models.is_empty(),
            "a missed probe reports no models, not a restart"
        );
        assert_eq!(managed.version.as_deref(), Some("test"));

        // `status` agrees with the managed health check.
        assert_eq!(
            status(),
            LocalServiceStatus::managed("http://127.0.0.1:65535", Vec::new(), "test")
        );
        assert_eq!(active_endpoint().as_deref(), Some("http://127.0.0.1:65535"));

        let _ = stop_running();
        assert!(managed_status().is_none());
    }

    #[test]
    fn an_exited_child_is_not_managed() {
        let _guard = SERVICE_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());

        let mut child = short_lived_process()
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("a short-lived process should start");
        let _ = child.wait();

        *running_lock() = Some(RunningService {
            child,
            endpoint: "http://127.0.0.1:65535".to_string(),
            version: "test".to_string(),
        });

        assert!(
            managed_status().is_none(),
            "an exited child is the only reason to stop it"
        );
        assert_eq!(active_endpoint(), None);
        let _ = stop_running();
    }

    #[test]
    fn stop_kills_and_reaps_the_managed_child() {
        let _guard = SERVICE_LOCK
            .lock()
            .unwrap_or_else(|error| error.into_inner());

        let child = long_running_process()
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("a dummy long-running process should start");
        let pid = child.id();

        *running_lock() = Some(RunningService {
            child,
            endpoint: "http://127.0.0.1:65535".to_string(),
            version: "test".to_string(),
        });
        assert_eq!(
            active_endpoint().as_deref(),
            Some("http://127.0.0.1:65535"),
            "a live child should report its endpoint"
        );

        // `stop` takes the child out of the slot; the taken handle proves the
        // process was terminated and reaped.
        let mut stopped = stop_running().expect("the managed child should be taken");
        assert_eq!(stopped.child.id(), pid);
        assert!(
            matches!(stopped.child.try_wait(), Ok(Some(_))),
            "the child should have been killed and reaped"
        );
        assert_eq!(active_endpoint(), None);

        // Safe to call again, and safe with nothing left.
        stop();
        stop();
        assert_eq!(active_endpoint(), None);
    }
}
