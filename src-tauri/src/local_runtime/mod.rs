//! The bundled Ollama runtime for Windows: download, verify, unpack, and report
//! progress.
//!
//! The bundled runtime is Windows-only. On Windows the app needs no separate
//! Ollama install: on first local use the renderer calls
//! `local_runtime_install`, and this module downloads the pinned CLI archive
//! from the official GitHub release, checks its exact byte count and SHA-256,
//! and unpacks it under `<app_local_data_dir>/runtime/ollama/<version>/`,
//! recording the executable's path in `installed.json`. On macOS and Linux the
//! install reports that the bundled runtime is unsupported, and the app uses an
//! external Ollama on the default port instead.
//!
//! The archive is about 1.6 GB, so the work runs on a dedicated thread and
//! progress is published in a process-wide state that the command layer reads.
//! The HTTP request follows redirects because GitHub serves release assets from
//! `objects.githubusercontent.com`; the loopback Ollama client in `local_llm`
//! stays redirect-free.
//!
//! This module only downloads and resolves; [`service`] starts and stops the
//! server from the path [`ollama_exe`] resolves.
//!
//! Layout for version `0.40.17`, with `RUNTIME_DIR = "runtime/ollama"`:
//!
//! ```text
//! <data dir>/runtime/ollama/installed.json
//! <data dir>/runtime/ollama/0.40.17/ollama.exe
//! <data dir>/runtime/ollama/0.40.17/...       (libraries, whatever the zip ships)
//! ```
//!
//! The marker stores the executable relative to `runtime/ollama`, so it stays
//! valid whether the zip's entries sit at the archive root or inside a wrapping
//! directory.

pub mod models;
pub mod service;

use std::fs::{self, File};
use std::io::{self, Read, Seek};
#[cfg(any(windows, test))]
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard, OnceLock};
#[cfg(any(windows, test))]
use std::time::Duration;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
#[cfg(any(windows, test))]
use sha2::{Digest, Sha256};
use thiserror::Error;

/// Pinned Ollama release. Bumping this is one edit: the URL, the target
/// directory, and the part file name all derive from it.
pub const OLLAMA_VERSION: &str = "0.40.17";

/// Release asset name, built into the download URL.
pub const ARCHIVE_NAME: &str = "ollama-windows-amd64.zip";

/// Exact size of the pinned archive in bytes.
pub const ARCHIVE_BYTES: u64 = 1_618_522_644;

/// SHA-256 of the pinned archive, lowercase hex.
pub const ARCHIVE_SHA256: &str = "3dd80f6e3a9699f2eadf4ac418f00529cee594df9557541806eda1f1f3f5588a";

/// Directory under the caller-supplied data dir that holds the runtime.
pub const RUNTIME_DIR: &str = "runtime/ollama";

/// Marker written once an install is complete.
pub const MARKER_FILE: &str = "installed.json";

/// The executable inside the archive.
pub const OLLAMA_EXE: &str = "ollama.exe";

/// GitHub redirects the asset to `objects.githubusercontent.com`.
#[cfg(windows)]
const MAX_REDIRECTS: usize = 10;
/// The download itself may take minutes; the connect step is bounded tighter.
#[cfg(windows)]
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
/// Total budget for one archive download, so a stalled socket fails instead of hanging.
#[cfg(windows)]
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(3600);
/// Progress is published at most about this often.
const PROGRESS_STEP: u64 = 1_048_576;
/// Bytes read from the socket per iteration.
#[cfg(any(windows, test))]
const COPY_BUFFER: usize = 256 * 1024;
/// How deep to look for `ollama.exe` after extraction.
const MAX_SEARCH_DEPTH: u8 = 8;

#[cfg(windows)]
const USER_AGENT: &str = concat!("researchSpace/", env!("CARGO_PKG_VERSION"));

const DOWNLOAD_FAILED: &str = "The local model runtime could not be downloaded. Check your connection and free disk space, then try again.";
const CHECKSUM_FAILED: &str = "The local model runtime download did not match its expected checksum and was discarded. Check your connection, then try again.";
const EXTRACT_FAILED: &str =
    "The local model runtime could not be unpacked. Check free disk space, then try again.";
const INSTALL_FAILED: &str =
    "The local model runtime could not be installed. Check free disk space, then try again.";
#[cfg(not(windows))]
const UNSUPPORTED_PLATFORM: &str = "The bundled local model runtime ships for Windows only. Install Ollama yourself and the app will use the server on the default port.";

/// The URL for the pinned release, built from [`OLLAMA_VERSION`].
pub fn archive_url() -> String {
    format!("https://github.com/ollama/ollama/releases/download/v{OLLAMA_VERSION}/{ARCHIVE_NAME}")
}

/// Where the install stands. Serialised lowercase, as the renderer expects.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum RuntimePhase {
    Idle,
    Downloading,
    Extracting,
    Ready,
    Failed,
    Cancelled,
}

/// Progress published to the renderer.
///
/// `completed` and `total` are bytes of the active phase; on `ready`, `failed`,
/// and `cancelled` they may be stale or zero. `message` is a user-facing
/// sentence and is present only on `failed`. `version` is present on `ready`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeState {
    pub phase: RuntimePhase,
    pub completed: u64,
    pub total: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

impl RuntimeState {
    fn idle() -> Self {
        Self {
            phase: RuntimePhase::Idle,
            completed: 0,
            total: 0,
            message: None,
            version: None,
        }
    }

    fn downloading(total: u64) -> Self {
        Self {
            phase: RuntimePhase::Downloading,
            completed: 0,
            total,
            message: None,
            version: None,
        }
    }

    fn extracting(total: u64) -> Self {
        Self {
            phase: RuntimePhase::Extracting,
            completed: 0,
            total,
            message: None,
            version: None,
        }
    }

    fn ready(version: &str) -> Self {
        Self {
            phase: RuntimePhase::Ready,
            completed: 0,
            total: 0,
            message: None,
            version: Some(version.to_string()),
        }
    }

    fn failed(message: &str) -> Self {
        Self {
            phase: RuntimePhase::Failed,
            completed: 0,
            total: 0,
            message: Some(message.to_string()),
            version: None,
        }
    }

    fn cancelled() -> Self {
        Self {
            phase: RuntimePhase::Cancelled,
            completed: 0,
            total: 0,
            message: None,
            version: None,
        }
    }
}

impl Default for RuntimeState {
    fn default() -> Self {
        Self::idle()
    }
}

/// The marker file: proof that a verified archive was unpacked.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeMarker {
    version: String,
    sha256: String,
    /// Path of `ollama.exe` relative to `runtime/ollama`, `/`-separated.
    exe: String,
    /// ISO-8601 UTC, e.g. `2026-11-22T10:00:00.000Z`.
    installed_at: String,
}

/// Why an install attempt stopped. Messages stay internal; the state carries a
/// fixed user-facing sentence.
#[derive(Debug, Error)]
enum RuntimeError {
    #[error("the install was cancelled")]
    Cancelled,
    #[error("the download failed")]
    Network,
    #[error("the downloaded bytes did not match the pinned archive")]
    Checksum,
    #[error("the archive has no usable layout")]
    Archive,
    #[error("the archive contains an unsafe path")]
    UnsafeEntry,
    #[error("the marker could not be written")]
    Marker,
    /// The pinned archive only ships Windows executables, so macOS and Linux
    /// install through an external Ollama instead.
    #[cfg(not(windows))]
    #[error("the bundled runtime is not available on this platform")]
    Unsupported,
    #[error(transparent)]
    Io(#[from] io::Error),
}

impl RuntimeError {
    /// A short actionable sentence for the renderer. Never the URL, a body, or
    /// a stack trace.
    fn user_message(&self) -> &'static str {
        match self {
            Self::Cancelled => "The local model runtime setup was cancelled.",
            Self::Network => DOWNLOAD_FAILED,
            Self::Checksum => CHECKSUM_FAILED,
            Self::Archive | Self::UnsafeEntry => EXTRACT_FAILED,
            Self::Marker | Self::Io(_) => INSTALL_FAILED,
            #[cfg(not(windows))]
            Self::Unsupported => UNSUPPORTED_PLATFORM,
        }
    }
}

static STATE: OnceLock<Mutex<RuntimeState>> = OnceLock::new();
static CANCEL: AtomicBool = AtomicBool::new(false);
/// True while a worker thread owns the install; prevents a second worker.
static ACTIVE: AtomicBool = AtomicBool::new(false);

fn state_lock() -> MutexGuard<'static, RuntimeState> {
    STATE
        .get_or_init(|| Mutex::new(RuntimeState::idle()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn set_state(next: RuntimeState) {
    *state_lock() = next;
}

/// Updates the byte counters without changing the phase, and only while a
/// transfer is active, so a late callback cannot overwrite a terminal state.
fn set_progress(completed: u64, total: u64) {
    let mut state = state_lock();
    if matches!(
        state.phase,
        RuntimePhase::Downloading | RuntimePhase::Extracting
    ) {
        state.completed = completed;
        state.total = total;
    }
}

/// A copy of the current progress, safe to call from a command at any time.
pub fn state() -> RuntimeState {
    state_lock().clone()
}

/// The current state, upgraded to `ready` when a valid marker exists but this
/// process has not installed anything yet, as after an app restart.
///
/// Reads the marker only: it never starts a download and never changes the
/// published state.
pub fn state_at(data_dir: &Path) -> RuntimeState {
    let current = state();
    if current.phase != RuntimePhase::Idle {
        return current;
    }

    match read_marker(data_dir) {
        Some(marker) => RuntimeState::ready(&marker.version),
        None => current,
    }
}

/// Asks the active worker to stop. The worker observes the flag between chunks
/// and publishes `cancelled` after deleting the partial download.
pub fn cancel() -> RuntimeState {
    CANCEL.store(true, Ordering::SeqCst);
    state()
}

/// Starts the install, or returns the current state when there is nothing new
/// to do. Idempotent: a valid marker returns `ready`; an active worker is left
/// alone.
pub fn install(data_dir: &Path) -> RuntimeState {
    if let Some(marker) = read_marker(data_dir) {
        let ready = RuntimeState::ready(&marker.version);
        set_state(ready.clone());
        return ready;
    }

    if ACTIVE
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return state();
    }

    CANCEL.store(false, Ordering::SeqCst);
    let initial = RuntimeState::downloading(ARCHIVE_BYTES);
    set_state(initial.clone());

    let owned_dir = data_dir.to_path_buf();
    let spawned = std::thread::Builder::new()
        .name("local-runtime-install".to_string())
        .spawn(move || run_install(&owned_dir));

    if spawned.is_err() {
        ACTIVE.store(false, Ordering::SeqCst);
        let failed = RuntimeState::failed(INSTALL_FAILED);
        set_state(failed.clone());
        return failed;
    }

    initial
}

/// The version recorded in a valid marker, if one exists.
pub fn installed_version(data_dir: &Path) -> Option<String> {
    read_marker(data_dir).map(|marker| marker.version)
}

/// The unpacked `ollama.exe` for the pinned version, if the marker is valid and
/// the file still exists.
pub fn ollama_exe(data_dir: &Path) -> Option<PathBuf> {
    let marker = read_marker(data_dir)?;
    marker_exe_path(&runtime_root(data_dir), &marker)
}

fn runtime_root(data_dir: &Path) -> PathBuf {
    data_dir.join(RUNTIME_DIR)
}

fn marker_path(data_dir: &Path) -> PathBuf {
    runtime_root(data_dir).join(MARKER_FILE)
}

/// Runs on the worker thread and always publishes a terminal state.
fn run_install(data_dir: &Path) {
    let outcome = install_worker(data_dir);
    let next = match outcome {
        Ok(marker) => RuntimeState::ready(&marker.version),
        Err(RuntimeError::Cancelled) => RuntimeState::cancelled(),
        Err(error) => RuntimeState::failed(error.user_message()),
    };

    if next.phase != RuntimePhase::Ready {
        cleanup_partial(data_dir);
    }

    set_state(next);
    ACTIVE.store(false, Ordering::SeqCst);
}

fn install_worker(data_dir: &Path) -> Result<RuntimeMarker, RuntimeError> {
    let root = runtime_root(data_dir);
    fs::create_dir_all(&root)?;

    let version_dir = root.join(OLLAMA_VERSION);
    let part = root.join(format!("ollama-{OLLAMA_VERSION}.zip.part"));

    download_archive(&part)?;

    if CANCEL.load(Ordering::SeqCst) {
        return Err(RuntimeError::Cancelled);
    }

    set_state(RuntimeState::extracting(ARCHIVE_BYTES));
    if version_dir.exists() {
        fs::remove_dir_all(&version_dir)?;
    }
    fs::create_dir_all(&version_dir)?;

    let archive_file = File::open(&part)?;
    let progress_reader = ProgressReader::new(archive_file, ARCHIVE_BYTES);
    let exe_relative = extract_archive(progress_reader, &version_dir, &CANCEL)?;

    remove_file_if_exists(&part);

    let marker = RuntimeMarker {
        version: OLLAMA_VERSION.to_string(),
        sha256: ARCHIVE_SHA256.to_string(),
        exe: format!("{OLLAMA_VERSION}/{}", slash_path(&exe_relative)),
        installed_at: iso8601_utc(SystemTime::now()),
    };
    write_marker(&root, &marker)?;

    Ok(marker)
}

/// Removes the part file and a partially unpacked version directory. Runs only
/// after a failed or cancelled install; a valid marker is never touched because
/// `install` short-circuits before spawning.
fn cleanup_partial(data_dir: &Path) {
    let root = runtime_root(data_dir);
    remove_file_if_exists(&root.join(format!("ollama-{OLLAMA_VERSION}.zip.part")));
    let _ = fs::remove_dir_all(root.join(OLLAMA_VERSION));
}

/// Downloads and verifies the pinned archive into `dest`. The pinned archive is
/// a Windows build, so other platforms refuse instead of fetching 1.6 GB they
/// cannot run.
#[cfg(not(windows))]
fn download_archive(_dest: &Path) -> Result<(), RuntimeError> {
    Err(RuntimeError::Unsupported)
}

/// Downloads and verifies the pinned archive into `dest`.
#[cfg(windows)]
fn download_archive(dest: &Path) -> Result<(), RuntimeError> {
    let client = reqwest::blocking::Client::builder()
        .redirect(reqwest::redirect::Policy::limited(MAX_REDIRECTS))
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(DOWNLOAD_TIMEOUT)
        .user_agent(USER_AGENT)
        .build()
        .map_err(|_| RuntimeError::Network)?;

    let mut response = client
        .get(archive_url())
        .send()
        .map_err(|_| RuntimeError::Network)?;
    if !response.status().is_success() {
        return Err(RuntimeError::Network);
    }

    let total = response.content_length().unwrap_or(ARCHIVE_BYTES);
    set_progress(0, total);

    receive_to_file(
        &mut response,
        dest,
        &CANCEL,
        ARCHIVE_BYTES,
        ARCHIVE_SHA256,
        total,
        &mut |completed, total| set_progress(completed, total),
    )
    .map(|_| ())
}

/// Streams `reader` into `dest`, verifying the byte count and SHA-256. On any
/// failure the part file is deleted, so a retry never resumes from bad bytes.
#[cfg(any(windows, test))]
fn receive_to_file<R: Read>(
    reader: &mut R,
    dest: &Path,
    cancel: &AtomicBool,
    expected_bytes: u64,
    expected_sha256: &str,
    total: u64,
    on_progress: &mut dyn FnMut(u64, u64),
) -> Result<u64, RuntimeError> {
    let outcome = write_verified(
        reader,
        dest,
        cancel,
        expected_bytes,
        expected_sha256,
        total,
        on_progress,
    );
    if outcome.is_err() {
        remove_file_if_exists(dest);
    }
    outcome
}

#[cfg(any(windows, test))]
fn write_verified<R: Read>(
    reader: &mut R,
    dest: &Path,
    cancel: &AtomicBool,
    expected_bytes: u64,
    expected_sha256: &str,
    total: u64,
    on_progress: &mut dyn FnMut(u64, u64),
) -> Result<u64, RuntimeError> {
    let file = File::create(dest)?;
    let mut writer = HashingWriter::new(BufWriter::new(file));
    let mut buffer = vec![0_u8; COPY_BUFFER];
    let mut completed = 0_u64;
    let mut reported = 0_u64;

    loop {
        if cancel.load(Ordering::SeqCst) {
            return Err(RuntimeError::Cancelled);
        }
        let count = reader.read(&mut buffer)?;
        if count == 0 {
            break;
        }
        writer.write_all(&buffer[..count])?;
        completed += count as u64;
        if completed - reported >= PROGRESS_STEP {
            reported = completed;
            on_progress(completed, total);
        }
    }

    let (buffered, digest, written) = writer.finish();
    let file = buffered
        .into_inner()
        .map_err(|error| RuntimeError::Io(error.into_error()))?;
    file.sync_all()?;

    if completed != expected_bytes || written != expected_bytes {
        return Err(RuntimeError::Checksum);
    }
    if !digest.eq_ignore_ascii_case(expected_sha256) {
        return Err(RuntimeError::Checksum);
    }
    if completed != reported {
        on_progress(completed, total);
    }

    Ok(completed)
}

/// A writer that hashes and counts what passes through it, so the 1.6 GB
/// archive is never read twice.
#[cfg(any(windows, test))]
struct HashingWriter<W> {
    inner: W,
    hasher: Sha256,
    written: u64,
}

#[cfg(any(windows, test))]
impl<W> HashingWriter<W> {
    fn new(inner: W) -> Self {
        Self {
            inner,
            hasher: Sha256::new(),
            written: 0,
        }
    }

    fn finish(self) -> (W, String, u64) {
        let digest = to_hex(self.hasher.finalize());
        (self.inner, digest, self.written)
    }
}

#[cfg(any(windows, test))]
impl<W: Write> Write for HashingWriter<W> {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        let count = self.inner.write(buffer)?;
        self.hasher.update(&buffer[..count]);
        self.written += count as u64;
        Ok(count)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

/// Reads an archive while publishing compressed bytes consumed as progress.
struct ProgressReader<R> {
    inner: R,
    total: u64,
    read: u64,
    reported: u64,
}

impl<R> ProgressReader<R> {
    fn new(inner: R, total: u64) -> Self {
        Self {
            inner,
            total,
            read: 0,
            reported: 0,
        }
    }

    fn note_progress(&mut self) {
        if self.read - self.reported >= PROGRESS_STEP {
            self.reported = self.read;
            set_progress(self.read.min(self.total), self.total);
        }
    }
}

impl<R: Read> Read for ProgressReader<R> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let count = self.inner.read(buffer)?;
        self.read += count as u64;
        self.note_progress();
        Ok(count)
    }
}

impl<R: Seek> Seek for ProgressReader<R> {
    fn seek(&mut self, position: io::SeekFrom) -> io::Result<u64> {
        self.inner.seek(position)
    }
}

/// Unpacks `reader` into `target` with zip-slip protection and returns the path
/// of `ollama.exe` relative to `target`.
///
/// Accepts both layouts seen in release archives: entries at the archive root,
/// or entries under one wrapping directory. Symbolic links are skipped; nothing
/// is ever written outside `target`.
fn extract_archive<R: Read + Seek>(
    reader: R,
    target: &Path,
    cancel: &AtomicBool,
) -> Result<PathBuf, RuntimeError> {
    let mut archive = zip::ZipArchive::new(reader).map_err(|_| RuntimeError::Archive)?;

    for index in 0..archive.len() {
        if cancel.load(Ordering::SeqCst) {
            return Err(RuntimeError::Cancelled);
        }

        let mut entry = archive.by_index(index).map_err(|_| RuntimeError::Archive)?;
        if entry.is_dir() || is_symlink(&entry) {
            continue;
        }

        let name = entry.name().to_string();
        let relative = entry_relative_path(&name).ok_or(RuntimeError::UnsafeEntry)?;
        let destination = target.join(&relative);
        if !destination.starts_with(target) {
            return Err(RuntimeError::UnsafeEntry);
        }
        if let Some(parent) = destination.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut file = File::create(&destination)?;
        io::copy(&mut entry, &mut file)?;
    }

    find_ollama_exe(target).ok_or(RuntimeError::Archive)
}

/// A `/`- or `\`-separated archive entry converted to a safe relative path.
/// Rejects absolute paths, drive prefixes, empty segments, `.` and `..`.
fn entry_relative_path(name: &str) -> Option<PathBuf> {
    if name.is_empty() {
        return None;
    }

    let mut relative = PathBuf::new();
    for segment in name.split(['/', '\\']) {
        if segment.is_empty() || segment == "." || segment == ".." || segment.contains(':') {
            return None;
        }
        relative.push(segment);
    }

    Some(relative)
}

/// Finds `ollama.exe` anywhere under `root` and returns its `root`-relative path.
fn find_ollama_exe(root: &Path) -> Option<PathBuf> {
    let absolute = find_named_entry(root, OLLAMA_EXE, 0)?;
    absolute.strip_prefix(root).ok().map(Path::to_path_buf)
}

fn find_named_entry(dir: &Path, name: &str, depth: u8) -> Option<PathBuf> {
    if depth > MAX_SEARCH_DEPTH {
        return None;
    }

    let entries = fs::read_dir(dir).ok()?;
    let mut paths: Vec<PathBuf> = entries
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .collect();
    paths.sort();

    for path in &paths {
        if path.file_name().and_then(|value| value.to_str()) == Some(name) && path.is_file() {
            return Some(path.clone());
        }
    }
    for path in &paths {
        if path.is_dir() {
            if let Some(found) = find_named_entry(path, name, depth + 1) {
                return Some(found);
            }
        }
    }

    None
}

fn is_symlink<R: Read>(entry: &zip::read::ZipFile<'_, R>) -> bool {
    const MODE_MASK: u32 = 0o170_000;
    const MODE_SYMLINK: u32 = 0o120_000;
    entry
        .unix_mode()
        .is_some_and(|mode| mode & MODE_MASK == MODE_SYMLINK)
}

/// Reads and validates the marker. `None` for a missing, corrupt, stale, or
/// unsafe marker.
fn read_marker(data_dir: &Path) -> Option<RuntimeMarker> {
    let bytes = fs::read(marker_path(data_dir)).ok()?;
    let marker: RuntimeMarker = serde_json::from_slice(&bytes).ok()?;

    if marker.version != OLLAMA_VERSION || !marker.sha256.eq_ignore_ascii_case(ARCHIVE_SHA256) {
        return None;
    }
    marker_exe_path(&runtime_root(data_dir), &marker)?;

    Some(marker)
}

/// Resolves the marker's `exe` and confirms it is the expected file.
fn marker_exe_path(root: &Path, marker: &RuntimeMarker) -> Option<PathBuf> {
    let relative = entry_relative_path(&marker.exe)?;
    if relative.file_name().and_then(|value| value.to_str()) != Some(OLLAMA_EXE) {
        return None;
    }
    let absolute = root.join(relative);
    absolute.is_file().then_some(absolute)
}

fn write_marker(root: &Path, marker: &RuntimeMarker) -> Result<(), RuntimeError> {
    let json = serde_json::to_vec_pretty(marker).map_err(|_| RuntimeError::Marker)?;
    let path = root.join(MARKER_FILE);
    let temp = root.join(format!("{MARKER_FILE}.tmp"));
    fs::write(&temp, json)?;
    if path.exists() {
        fs::remove_file(&path)?;
    }
    fs::rename(&temp, &path)?;
    Ok(())
}

fn remove_file_if_exists(path: &Path) {
    match fs::remove_file(path) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(_) => {}
    }
}

fn slash_path(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

#[cfg(any(windows, test))]
fn to_hex(bytes: impl AsRef<[u8]>) -> String {
    let mut hex = String::with_capacity(bytes.as_ref().len() * 2);
    for byte in bytes.as_ref() {
        hex.push_str(&format!("{byte:02x}"));
    }
    hex
}

#[cfg(test)]
fn sha256_hex(data: &[u8]) -> String {
    to_hex(Sha256::digest(data))
}

/// ISO-8601 UTC with milliseconds, e.g. `2026-11-22T10:00:00.000Z`. No date
/// crate is a dependency, so the calendar conversion is local and tested.
fn iso8601_utc(time: SystemTime) -> String {
    let since_epoch = time.duration_since(UNIX_EPOCH).unwrap_or_default();
    let seconds = since_epoch.as_secs();
    let millis = since_epoch.subsec_millis();
    let (year, month, day) = civil_from_days((seconds / 86_400) as i64);
    let remainder = seconds % 86_400;
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{millis:03}Z",
        remainder / 3_600,
        (remainder % 3_600) / 60,
        remainder % 60
    )
}

/// Days since 1970-01-01 to a proleptic Gregorian date (Howard Hinnant's
/// `civil_from_days`).
fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let shifted = days + 719_468;
    let era = if shifted >= 0 {
        shifted
    } else {
        shifted - 146_096
    } / 146_097;
    let day_of_era = (shifted - era * 146_097) as u64;
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let year = year_of_era as i64 + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_prime = (5 * day_of_year + 2) / 153;
    let day = (day_of_year - (153 * month_prime + 2) / 5 + 1) as u32;
    let month = if month_prime < 10 {
        month_prime + 3
    } else {
        month_prime - 9
    } as u32;
    let year = if month <= 2 { year + 1 } else { year };
    (year, month, day)
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::io::Cursor;
    use std::sync::Mutex as StdMutex;

    use crate::testing::TempDir;

    /// Tests that touch the process-wide state take this lock.
    static STATE_LOCK: StdMutex<()> = StdMutex::new(());

    fn build_zip(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut writer = zip::ZipWriter::new(Cursor::new(Vec::new()));
        let options = zip::write::SimpleFileOptions::default();
        for (name, data) in entries {
            writer
                .start_file(*name, options)
                .expect("a test zip entry should start");
            writer
                .write_all(data)
                .expect("a test zip entry should be writable");
        }
        writer
            .finish()
            .expect("the test zip should finish")
            .into_inner()
    }

    fn sha256_file(path: &Path) -> String {
        let mut file = File::open(path).expect("the file should open");
        let mut hasher = Sha256::new();
        let mut buffer = vec![0_u8; 4_096];
        loop {
            let count = file.read(&mut buffer).expect("the file should read");
            if count == 0 {
                break;
            }
            hasher.update(&buffer[..count]);
        }
        to_hex(hasher.finalize())
    }

    #[test]
    fn hashes_the_known_sha256_vector() {
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn hashing_writer_matches_a_one_shot_hash() {
        let mut writer = HashingWriter::new(Vec::new());
        writer.write_all(b"ab").expect("first write should succeed");
        writer.write_all(b"c").expect("second write should succeed");
        writer.flush().expect("flush should succeed");
        let (bytes, digest, written) = writer.finish();

        assert_eq!(bytes, b"abc");
        assert_eq!(written, 3);
        assert_eq!(digest, sha256_hex(b"abc"));
    }

    #[test]
    fn accepts_safe_entry_paths_and_rejects_escapes() {
        for (name, expected) in [
            ("ollama.exe", Some(PathBuf::from("ollama.exe"))),
            (
                "ollama-v0.40.17/lib/x.dll",
                Some(PathBuf::from("ollama-v0.40.17").join("lib").join("x.dll")),
            ),
            (
                r"ollama-v0.40.17\lib\x.dll",
                Some(PathBuf::from("ollama-v0.40.17").join("lib").join("x.dll")),
            ),
        ] {
            assert_eq!(entry_relative_path(name), expected, "rejected {name}");
        }

        for name in [
            "",
            "../escape.txt",
            "..\\escape.txt",
            "dir/../../escape.txt",
            "/absolute.txt",
            "\\absolute.txt",
            "C:\\Windows\\System32\\evil.dll",
            "C:/Windows/System32/evil.dll",
            "c:evil.dll",
            "./relative.txt",
            "dir//file.txt",
            "dir/",
        ] {
            assert!(
                entry_relative_path(name).is_none(),
                "accepted unsafe path {name:?}"
            );
        }
    }

    #[test]
    fn extracts_a_flat_archive_and_resolves_the_executable() {
        let temp = TempDir::new("runtime-flat");
        let target = temp.path();
        let bytes = build_zip(&[
            ("ollama.exe", b"binary"),
            ("lib/x.dll", b"library"),
            ("lib/nested/y.dll", b"nested"),
        ]);

        let exe = extract_archive(Cursor::new(bytes), target, &AtomicBool::new(false))
            .expect("a flat archive should extract");

        assert_eq!(exe, PathBuf::from("ollama.exe"));
        assert_eq!(
            fs::read(target.join("ollama.exe")).expect("the executable should exist"),
            b"binary"
        );
        assert!(target.join("lib").join("x.dll").is_file());
        assert!(target.join("lib").join("nested").join("y.dll").is_file());
    }

    #[test]
    fn extracts_a_wrapping_directory_layout() {
        let temp = TempDir::new("runtime-wrapped");
        let target = temp.path();
        let bytes = build_zip(&[
            ("ollama-v0.40.17/ollama.exe", b"binary"),
            ("ollama-v0.40.17/lib/x.dll", b"library"),
        ]);

        let exe = extract_archive(Cursor::new(bytes), target, &AtomicBool::new(false))
            .expect("a wrapping directory should extract");

        assert_eq!(exe, PathBuf::from("ollama-v0.40.17").join("ollama.exe"));
        assert!(target.join(&exe).is_file());
    }

    #[test]
    fn rejects_a_zip_slip_entry_without_writing_outside_the_target() {
        let temp = TempDir::new("runtime-slip");
        let root = temp.path();
        let target = root.join("runtime").join("0.40.17");
        fs::create_dir_all(&target).expect("the target directory should be creatable");
        let bytes = build_zip(&[("../escape.txt", b"escaped")]);

        let result = extract_archive(Cursor::new(bytes), &target, &AtomicBool::new(false));

        assert!(matches!(result, Err(RuntimeError::UnsafeEntry)));
        assert!(!root.join("runtime").join("escape.txt").exists());
        assert!(!root.join("escape.txt").exists());
    }

    #[test]
    fn rejects_an_archive_without_the_executable() {
        let temp = TempDir::new("runtime-no-exe");
        let bytes = build_zip(&[("lib/x.dll", b"library")]);

        let result = extract_archive(Cursor::new(bytes), temp.path(), &AtomicBool::new(false));

        assert!(matches!(result, Err(RuntimeError::Archive)));
    }

    #[test]
    fn reads_a_valid_marker_and_resolves_the_executable() {
        let temp = TempDir::new("runtime-marker");
        let root = runtime_root(temp.path());
        let version_dir = root.join(OLLAMA_VERSION);
        fs::create_dir_all(&version_dir).expect("the version directory should be creatable");
        fs::write(version_dir.join(OLLAMA_EXE), b"binary").expect("the executable should write");
        let marker = RuntimeMarker {
            version: OLLAMA_VERSION.to_string(),
            sha256: ARCHIVE_SHA256.to_string(),
            exe: format!("{OLLAMA_VERSION}/{OLLAMA_EXE}"),
            installed_at: "2026-11-22T10:00:00.000Z".to_string(),
        };
        write_marker(&root, &marker).expect("the marker should write");

        assert_eq!(read_marker(temp.path()), Some(marker));
        assert_eq!(
            installed_version(temp.path()),
            Some(OLLAMA_VERSION.to_string())
        );
        assert_eq!(ollama_exe(temp.path()), Some(version_dir.join(OLLAMA_EXE)));
    }

    #[test]
    fn treats_a_missing_or_corrupt_marker_as_not_installed() {
        let temp = TempDir::new("runtime-marker-missing");
        assert_eq!(installed_version(temp.path()), None);
        assert_eq!(ollama_exe(temp.path()), None);

        let root = runtime_root(temp.path());
        fs::create_dir_all(&root).expect("the runtime directory should be creatable");
        fs::write(root.join(MARKER_FILE), b"{ not json").expect("the corrupt marker should write");
        assert_eq!(installed_version(temp.path()), None);
        assert_eq!(ollama_exe(temp.path()), None);

        // A marker whose executable vanished is stale, not ready.
        assert!(write_marker(
            &root,
            &RuntimeMarker {
                version: OLLAMA_VERSION.to_string(),
                sha256: ARCHIVE_SHA256.to_string(),
                exe: format!("{OLLAMA_VERSION}/{OLLAMA_EXE}"),
                installed_at: "2026-11-22T10:00:00.000Z".to_string(),
            }
        )
        .is_ok());
        assert_eq!(installed_version(temp.path()), None);
    }

    #[test]
    fn install_returns_ready_for_an_existing_marker() {
        let _guard = STATE_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        let temp = TempDir::new("runtime-install-ready");
        let root = runtime_root(temp.path());
        let version_dir = root.join(OLLAMA_VERSION);
        fs::create_dir_all(&version_dir).expect("the version directory should be creatable");
        fs::write(version_dir.join(OLLAMA_EXE), b"binary").expect("the executable should write");
        write_marker(
            &root,
            &RuntimeMarker {
                version: OLLAMA_VERSION.to_string(),
                sha256: ARCHIVE_SHA256.to_string(),
                exe: format!("{OLLAMA_VERSION}/{OLLAMA_EXE}"),
                installed_at: "2026-11-22T10:00:00.000Z".to_string(),
            },
        )
        .expect("the marker should write");

        let installed = install(temp.path());

        assert_eq!(installed.phase, RuntimePhase::Ready);
        assert_eq!(installed.version.as_deref(), Some(OLLAMA_VERSION));
        assert_eq!(state().phase, RuntimePhase::Ready);
    }

    #[test]
    fn state_at_is_idle_without_a_marker() {
        let _guard = STATE_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        set_state(RuntimeState::idle());
        let temp = TempDir::new("runtime-state-at-empty");

        assert_eq!(state_at(temp.path()), RuntimeState::idle());
        assert_eq!(
            state().phase,
            RuntimePhase::Idle,
            "state_at must not publish a state"
        );
    }

    #[test]
    fn state_at_reports_ready_for_a_valid_marker() {
        let _guard = STATE_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        set_state(RuntimeState::idle());
        let temp = TempDir::new("runtime-state-at-ready");
        let root = runtime_root(temp.path());
        let version_dir = root.join(OLLAMA_VERSION);
        fs::create_dir_all(&version_dir).expect("the version directory should be creatable");
        fs::write(version_dir.join(OLLAMA_EXE), b"binary").expect("the executable should write");
        write_marker(
            &root,
            &RuntimeMarker {
                version: OLLAMA_VERSION.to_string(),
                sha256: ARCHIVE_SHA256.to_string(),
                exe: format!("{OLLAMA_VERSION}/{OLLAMA_EXE}"),
                installed_at: "2026-11-22T10:00:00.000Z".to_string(),
            },
        )
        .expect("the marker should write");

        let ready = state_at(temp.path());

        assert_eq!(ready.phase, RuntimePhase::Ready);
        assert_eq!(ready.version.as_deref(), Some(OLLAMA_VERSION));
        assert_eq!(
            state().phase,
            RuntimePhase::Idle,
            "state_at must not publish a state"
        );
    }

    #[test]
    fn state_at_ignores_a_corrupt_marker() {
        let _guard = STATE_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        set_state(RuntimeState::idle());
        let temp = TempDir::new("runtime-state-at-corrupt");
        let root = runtime_root(temp.path());
        fs::create_dir_all(&root).expect("the runtime directory should be creatable");
        fs::write(root.join(MARKER_FILE), b"{ not json").expect("the corrupt marker should write");

        assert_eq!(state_at(temp.path()).phase, RuntimePhase::Idle);
        assert_eq!(state().phase, RuntimePhase::Idle);
    }

    #[test]
    fn streams_a_reader_to_a_file_and_verifies_its_digest() {
        let temp = TempDir::new("runtime-stream");
        let dest = temp.path().join("part.zip");
        let body = b"the pinned archive bytes".to_vec();
        let digest = sha256_hex(&body);
        let mut reader = Cursor::new(body.clone());
        let mut progress: Vec<(u64, u64)> = Vec::new();

        let written = receive_to_file(
            &mut reader,
            &dest,
            &AtomicBool::new(false),
            body.len() as u64,
            &digest,
            body.len() as u64,
            &mut |completed, total| progress.push((completed, total)),
        )
        .expect("a correct stream should verify");

        assert_eq!(written, body.len() as u64);
        assert_eq!(sha256_file(&dest), digest);
        assert_eq!(
            progress.last(),
            Some(&(body.len() as u64, body.len() as u64))
        );
    }

    #[test]
    fn discards_a_part_file_with_a_wrong_digest() {
        let temp = TempDir::new("runtime-stream-digest");
        let dest = temp.path().join("part.zip");
        let body = b"the pinned archive bytes".to_vec();
        let mut reader = Cursor::new(body.clone());

        let result = receive_to_file(
            &mut reader,
            &dest,
            &AtomicBool::new(false),
            body.len() as u64,
            &sha256_hex(b"something else"),
            body.len() as u64,
            &mut |_, _| {},
        );

        assert!(matches!(result, Err(RuntimeError::Checksum)));
        assert!(!dest.exists(), "the part file must be deleted");
    }

    #[test]
    fn discards_a_short_body() {
        let temp = TempDir::new("runtime-stream-short");
        let dest = temp.path().join("part.zip");
        let body = b"short".to_vec();
        let mut reader = Cursor::new(body.clone());

        let result = receive_to_file(
            &mut reader,
            &dest,
            &AtomicBool::new(false),
            body.len() as u64 + 1,
            &sha256_hex(&body),
            body.len() as u64 + 1,
            &mut |_, _| {},
        );

        assert!(matches!(result, Err(RuntimeError::Checksum)));
        assert!(!dest.exists(), "the part file must be deleted");
    }

    #[test]
    fn cancelling_mid_stream_deletes_the_part_file() {
        let temp = TempDir::new("runtime-stream-cancel");
        let dest = temp.path().join("part.zip");
        let body = vec![7_u8; COPY_BUFFER * 2];
        let cancel = AtomicBool::new(true);
        let mut reader = Cursor::new(body.clone());

        let result = receive_to_file(
            &mut reader,
            &dest,
            &cancel,
            body.len() as u64,
            &sha256_hex(&body),
            body.len() as u64,
            &mut |_, _| {},
        );

        assert!(matches!(result, Err(RuntimeError::Cancelled)));
        assert!(!dest.exists(), "the part file must be deleted");
    }

    #[test]
    fn publishes_phase_transitions_and_camel_case_state() {
        let _guard = STATE_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        let _ = state();

        set_state(RuntimeState::downloading(ARCHIVE_BYTES));
        set_progress(1_024, ARCHIVE_BYTES);
        let downloading = state();
        assert_eq!(downloading.phase, RuntimePhase::Downloading);
        assert_eq!(downloading.completed, 1_024);
        assert_eq!(downloading.total, ARCHIVE_BYTES);

        set_state(RuntimeState::extracting(ARCHIVE_BYTES));
        set_progress(ARCHIVE_BYTES, ARCHIVE_BYTES);
        assert_eq!(state().phase, RuntimePhase::Extracting);

        set_state(RuntimeState::failed(CHECKSUM_FAILED));
        let failed = serde_json::to_value(state()).expect("the state should serialise");
        assert_eq!(failed["phase"], "failed");
        assert_eq!(failed["message"], CHECKSUM_FAILED);
        assert!(failed.get("version").is_none());

        set_state(RuntimeState::ready(OLLAMA_VERSION));
        let ready = serde_json::to_value(state()).expect("the state should serialise");
        assert_eq!(ready["phase"], "ready");
        assert_eq!(ready["version"], OLLAMA_VERSION);
        assert!(ready.get("message").is_none());

        set_state(RuntimeState::cancelled());
        assert_eq!(state().phase, RuntimePhase::Cancelled);

        set_state(RuntimeState::idle());
        assert_eq!(state(), RuntimeState::default());
    }

    #[test]
    fn progress_is_ignored_once_the_phase_is_terminal() {
        let _guard = STATE_LOCK.lock().unwrap_or_else(|error| error.into_inner());
        set_state(RuntimeState::ready(OLLAMA_VERSION));
        set_progress(5_000, ARCHIVE_BYTES);
        assert_eq!(state().completed, 0, "a late callback must not regress");
    }

    #[test]
    fn formats_iso8601_utc_instants() {
        assert_eq!(
            iso8601_utc(UNIX_EPOCH),
            "1970-01-01T00:00:00.000Z".to_string()
        );
        assert_eq!(
            iso8601_utc(UNIX_EPOCH + Duration::from_secs(1_700_000_000)),
            "2023-11-14T22:13:20.000Z".to_string()
        );
        assert_eq!(
            iso8601_utc(UNIX_EPOCH + Duration::from_millis(1_700_000_000_123)),
            "2023-11-14T22:13:20.123Z".to_string()
        );
    }

    #[test]
    fn builds_the_download_url_from_the_pinned_version() {
        let url = archive_url();
        assert_eq!(
            url,
            "https://github.com/ollama/ollama/releases/download/v0.40.17/ollama-windows-amd64.zip"
        );
        assert!(url.contains(OLLAMA_VERSION));
    }

    #[cfg(not(windows))]
    #[test]
    fn refuses_the_bundled_download_off_windows() {
        let temp = TempDir::new("runtime-unsupported");
        let dest = temp.path().join("part.zip");

        let result = download_archive(&dest);

        assert!(matches!(result, Err(RuntimeError::Unsupported)));
        assert!(!dest.exists(), "no part file must be written");
        assert_eq!(
            RuntimeError::Unsupported.user_message(),
            UNSUPPORTED_PLATFORM
        );
    }

    #[test]
    fn maps_errors_to_fixed_user_sentences() {
        for (error, expected) in [
            (RuntimeError::Network, DOWNLOAD_FAILED),
            (RuntimeError::Checksum, CHECKSUM_FAILED),
            (RuntimeError::Archive, EXTRACT_FAILED),
            (RuntimeError::UnsafeEntry, EXTRACT_FAILED),
            (RuntimeError::Marker, INSTALL_FAILED),
        ] {
            let message = error.user_message();
            assert_eq!(message, expected);
            assert!(!message.contains("github.com"));
            assert!(!message.contains("http"));
        }
    }
}
