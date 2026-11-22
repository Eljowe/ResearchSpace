//! The bundled Ollama runtime on every supported platform: download, verify,
//! unpack, and report progress.
//!
//! The app needs no separate Ollama install. On first local use the renderer
//! calls `local_runtime_install`, and this module downloads the pinned CLI
//! archive for this platform from the official GitHub release, checks its exact
//! byte count and SHA-256, and unpacks it under
//! `<app_local_data_dir>/runtime/ollama/<version>/`, recording the executable's
//! path in `installed.json`. Windows ships a zip, macOS a gzipped tar with a
//! flat root, and Linux a zstd-compressed tar that keeps its `bin`/`lib` tree.
//! A target with no archive (android, an unknown architecture) reports that no
//! bundled runtime exists, and the app then uses an external Ollama on the
//! default port.
//!
//! The archive is up to about 1.6 GB, so the work runs on a dedicated thread and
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
//! <data dir>/runtime/ollama/0.40.17/ollama.exe     (Windows)
//! <data dir>/runtime/ollama/0.40.17/ollama         (macOS)
//! <data dir>/runtime/ollama/0.40.17/bin/ollama     (Linux)
//! <data dir>/runtime/ollama/0.40.17/...            (libraries, as the archive ships them)
//! ```
//!
//! The marker stores the executable relative to `runtime/ollama`, so it stays
//! valid whether the archive's entries sit at its root, inside a wrapping
//! directory, or under `bin`.

pub mod models;
pub mod service;

use std::fs::{self, File};
use std::io::{self, BufWriter, Read, Seek, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;

/// Pinned Ollama release. Bumping this is one edit: the URL, the target
/// directory, the part file name, and the per-platform archive table all derive
/// from it.
pub const OLLAMA_VERSION: &str = "0.40.17";

/// Directory under the caller-supplied data dir that holds the runtime.
pub const RUNTIME_DIR: &str = "runtime/ollama";

/// Marker written once an install is complete.
pub const MARKER_FILE: &str = "installed.json";

/// How a pinned archive is compressed. The container differs by platform, so
/// the kind travels with the pinned row instead of being inferred from a name.
// Each target's pinned row constructs only its own variant, so for a given build
// the other two are never constructed; `extract_archive` and its tests handle all three.
#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ArchiveKind {
    Zip,
    TarGz,
    TarZst,
}

/// One release asset: the file name GitHub serves, the exact size and digest we
/// accept, the container, and the executable's name inside it.
#[derive(Debug)]
struct PinnedArchive {
    file: &'static str,
    bytes: u64,
    sha256: &'static str,
    kind: ArchiveKind,
    exe: &'static str,
}

#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
const PINNED: PinnedArchive = PinnedArchive {
    file: "ollama-windows-amd64.zip",
    bytes: 1_618_522_644,
    sha256: "3dd80f6e3a9699f2eadf4ac418f00529cee594df9557541806eda1f1f3f5588a",
    kind: ArchiveKind::Zip,
    exe: "ollama.exe",
};

#[cfg(all(target_os = "windows", target_arch = "aarch64"))]
const PINNED: PinnedArchive = PinnedArchive {
    file: "ollama-windows-arm64.zip",
    bytes: 387_167_070,
    sha256: "f5eab93c7e6dca27f47d556489fa89f760979c6f6f83e0bf1cb26d38630ce83a",
    kind: ArchiveKind::Zip,
    exe: "ollama.exe",
};

/// One universal archive carries both the Intel and the Apple silicon binary.
#[cfg(target_os = "macos")]
const PINNED: PinnedArchive = PinnedArchive {
    file: "ollama-darwin.tgz",
    bytes: 187_626_746,
    sha256: "4b9db20d077c5a1e52fb4a6f2e6791f76ae945fd07c9b1a5647c82e927826653",
    kind: ArchiveKind::TarGz,
    exe: "ollama",
};

#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
const PINNED: PinnedArchive = PinnedArchive {
    file: "ollama-linux-amd64.tar.zst",
    bytes: 1_545_470_208,
    sha256: "1df9d6228bac5a22e420b242708c0d10e5b886db97bab99d446a41760f4e79af",
    kind: ArchiveKind::TarZst,
    exe: "ollama",
};

#[cfg(all(target_os = "linux", target_arch = "aarch64"))]
const PINNED: PinnedArchive = PinnedArchive {
    file: "ollama-linux-arm64.tar.zst",
    bytes: 1_601_174_092,
    sha256: "0ec632480057cef6300459d1fa7dbbb3fc188b9a7d56cd0b0a72d05927d90ecc",
    kind: ArchiveKind::TarZst,
    exe: "ollama",
};

#[cfg(any(
    all(target_os = "windows", target_arch = "x86_64"),
    all(target_os = "windows", target_arch = "aarch64"),
    target_os = "macos",
    all(target_os = "linux", target_arch = "x86_64"),
    all(target_os = "linux", target_arch = "aarch64"),
))]
fn pinned() -> Option<&'static PinnedArchive> {
    Some(&PINNED)
}

/// No release asset exists for this target, so nothing can be installed.
#[cfg(not(any(
    all(target_os = "windows", target_arch = "x86_64"),
    all(target_os = "windows", target_arch = "aarch64"),
    target_os = "macos",
    all(target_os = "linux", target_arch = "x86_64"),
    all(target_os = "linux", target_arch = "aarch64"),
)))]
fn pinned() -> Option<&'static PinnedArchive> {
    None
}

/// Exact byte count of this platform's pinned archive, or 0 when this target
/// has none. Shared code never cfg-gates on the platform.
fn archive_bytes() -> u64 {
    pinned().map_or(0, |archive| archive.bytes)
}

/// The executable's file name inside this platform's pinned archive. `ollama` is
/// the fallback only so the answer is total; a target with no archive never
/// installs.
fn exe_name() -> &'static str {
    pinned().map_or("ollama", |archive| archive.exe)
}

/// GitHub redirects the asset to `objects.githubusercontent.com`.
const MAX_REDIRECTS: usize = 10;
/// The download itself may take minutes; the connect step is bounded tighter.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
/// Total budget for one archive download, so a stalled socket fails instead of hanging.
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(3600);
/// Progress is published at most about this often.
const PROGRESS_STEP: u64 = 1_048_576;
/// Bytes read from the socket per iteration.
const COPY_BUFFER: usize = 256 * 1024;
/// How deep to look for the runtime executable after extraction.
const MAX_SEARCH_DEPTH: u8 = 8;

const USER_AGENT: &str = concat!("researchSpace/", env!("CARGO_PKG_VERSION"));

const DOWNLOAD_FAILED: &str = "The local model runtime could not be downloaded. Check your connection and free disk space, then try again.";
const CHECKSUM_FAILED: &str = "The local model runtime download did not match its expected checksum and was discarded. Check your connection, then try again.";
const EXTRACT_FAILED: &str =
    "The local model runtime could not be unpacked. Check free disk space, then try again.";
const INSTALL_FAILED: &str =
    "The local model runtime could not be installed. Check free disk space, then try again.";
const UNSUPPORTED_PLATFORM: &str = "This platform has no bundled local model runtime. Install Ollama yourself and the app will use the server on the default port.";

/// The URL for the pinned release, built from [`OLLAMA_VERSION`] and this
/// platform's archive file name.
pub fn archive_url() -> String {
    let file = pinned().map(|archive| archive.file).unwrap_or_default();
    format!("https://github.com/ollama/ollama/releases/download/v{OLLAMA_VERSION}/{file}")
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
/// and `cancelled` they may be stale or zero. `archiveBytes` is the pinned
/// archive size for this platform, so the renderer can show the real download
/// size before installing; it is 0 when the target has no bundled runtime.
/// `message` is a user-facing sentence and is present only on `failed`.
/// `version` is present on `ready`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeState {
    pub phase: RuntimePhase,
    pub completed: u64,
    pub total: u64,
    pub archive_bytes: u64,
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
            archive_bytes: archive_bytes(),
            message: None,
            version: None,
        }
    }

    fn downloading(total: u64) -> Self {
        Self {
            phase: RuntimePhase::Downloading,
            completed: 0,
            total,
            archive_bytes: archive_bytes(),
            message: None,
            version: None,
        }
    }

    fn extracting(total: u64) -> Self {
        Self {
            phase: RuntimePhase::Extracting,
            completed: 0,
            total,
            archive_bytes: archive_bytes(),
            message: None,
            version: None,
        }
    }

    fn ready(version: &str) -> Self {
        Self {
            phase: RuntimePhase::Ready,
            completed: 0,
            total: 0,
            archive_bytes: archive_bytes(),
            message: None,
            version: Some(version.to_string()),
        }
    }

    fn failed(message: &str) -> Self {
        Self {
            phase: RuntimePhase::Failed,
            completed: 0,
            total: 0,
            archive_bytes: archive_bytes(),
            message: Some(message.to_string()),
            version: None,
        }
    }

    fn cancelled() -> Self {
        Self {
            phase: RuntimePhase::Cancelled,
            completed: 0,
            total: 0,
            archive_bytes: archive_bytes(),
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
    /// Path of the runtime executable relative to `runtime/ollama`,
    /// `/`-separated.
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
    /// No archive exists for this target (android, an unknown architecture), so
    /// the app relies on an external Ollama instead.
    #[error("the bundled runtime has no archive for this platform")]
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
    let initial = RuntimeState::downloading(archive_bytes());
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
    let archive = pinned().ok_or(RuntimeError::Unsupported)?;
    let root = runtime_root(data_dir);
    fs::create_dir_all(&root)?;

    let version_dir = root.join(OLLAMA_VERSION);
    let part = part_path(&root);

    download_archive(&part)?;

    if CANCEL.load(Ordering::SeqCst) {
        return Err(RuntimeError::Cancelled);
    }

    set_state(RuntimeState::extracting(archive_bytes()));
    if version_dir.exists() {
        fs::remove_dir_all(&version_dir)?;
    }
    fs::create_dir_all(&version_dir)?;

    let archive_file = File::open(&part)?;
    let progress_reader = ProgressReader::new(archive_file, archive_bytes());
    let exe_relative = extract_archive(progress_reader, &version_dir, archive, &CANCEL)?;

    remove_file_if_exists(&part);

    let marker = RuntimeMarker {
        version: OLLAMA_VERSION.to_string(),
        sha256: archive.sha256.to_string(),
        exe: format!("{OLLAMA_VERSION}/{}", slash_path(&exe_relative)),
        installed_at: iso8601_utc(SystemTime::now()),
    };
    write_marker(&root, &marker)?;

    Ok(marker)
}

/// The in-progress download. Its extension does not matter: the pinned archive
/// kind, not the name, decides how it is unpacked.
fn part_path(root: &Path) -> PathBuf {
    root.join(format!("ollama-{OLLAMA_VERSION}.part"))
}

/// Removes the part file and a partially unpacked version directory. Runs only
/// after a failed or cancelled install; a valid marker is never touched because
/// `install` short-circuits before spawning.
fn cleanup_partial(data_dir: &Path) {
    let root = runtime_root(data_dir);
    remove_file_if_exists(&part_path(&root));
    let _ = fs::remove_dir_all(root.join(OLLAMA_VERSION));
}

/// Downloads and verifies this platform's pinned archive into `dest`. A target
/// with no archive refuses instead of fetching up to 1.6 GB it cannot run.
fn download_archive(dest: &Path) -> Result<(), RuntimeError> {
    let Some(archive) = pinned() else {
        return Err(RuntimeError::Unsupported);
    };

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

    let total = response.content_length().unwrap_or(archive.bytes);
    set_progress(0, total);

    receive_to_file(
        &mut response,
        dest,
        &CANCEL,
        archive.bytes,
        archive.sha256,
        total,
        &mut |completed, total| set_progress(completed, total),
    )
    .map(|_| ())
}

/// Streams `reader` into `dest`, verifying the byte count and SHA-256. On any
/// failure the part file is deleted, so a retry never resumes from bad bytes.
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
struct HashingWriter<W> {
    inner: W,
    hasher: Sha256,
    written: u64,
}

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

/// Unpacks `reader` into `target` and returns the runtime executable's path
/// relative to `target`.
///
/// The container, and the executable's name, come from the pinned row rather
/// than from the host, so an archive for another platform can still be unpacked
/// and inspected here. Every layout is written with the same path guard;
/// symbolic links are skipped and nothing is ever written outside `target`.
fn extract_archive<R: Read + Seek>(
    reader: R,
    target: &Path,
    archive: &PinnedArchive,
    cancel: &AtomicBool,
) -> Result<PathBuf, RuntimeError> {
    match archive.kind {
        ArchiveKind::Zip => extract_zip(reader, target, archive.exe, cancel),
        ArchiveKind::TarGz => extract_tar(
            flate2::read::GzDecoder::new(reader),
            target,
            archive.exe,
            cancel,
        ),
        ArchiveKind::TarZst => {
            let decoder = ruzstd::decoding::StreamingDecoder::new(reader)
                .map_err(|_| RuntimeError::Archive)?;
            extract_tar(decoder, target, archive.exe, cancel)
        }
    }
}

/// Unpacks a zip into `target` and returns `exe`'s path relative to `target`.
///
/// Accepts both layouts seen in release archives: entries at the archive root,
/// or entries under one wrapping directory.
fn extract_zip<R: Read + Seek>(
    reader: R,
    target: &Path,
    exe: &str,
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

    find_exe(target, exe).ok_or(RuntimeError::Archive)
}

/// Unpacks a tar stream into `target` and returns `exe`'s path relative to
/// `target`.
///
/// Only regular files are written. Directories, symbolic links, hard links,
/// and special files are skipped, so a link that points outside the archive can
/// never be materialised. On unix the entry's permission bits are kept, which
/// leaves `bin/ollama` executable.
fn extract_tar<R: Read>(
    reader: R,
    target: &Path,
    exe: &str,
    cancel: &AtomicBool,
) -> Result<PathBuf, RuntimeError> {
    let mut archive = tar::Archive::new(reader);
    let entries = archive.entries().map_err(|_| RuntimeError::Archive)?;

    for entry in entries {
        if cancel.load(Ordering::SeqCst) {
            return Err(RuntimeError::Cancelled);
        }

        let mut entry = entry.map_err(|_| RuntimeError::Archive)?;
        if !entry.header().entry_type().is_file() {
            continue;
        }

        let path = entry.path().map_err(|_| RuntimeError::Archive)?;
        let name = path.to_string_lossy().into_owned();
        let relative = entry_relative_path(&name).ok_or(RuntimeError::UnsafeEntry)?;
        let destination = target.join(&relative);
        if !destination.starts_with(target) {
            return Err(RuntimeError::UnsafeEntry);
        }

        #[cfg(unix)]
        let mode = entry.header().mode().ok().map(|mode| mode & 0o777);

        if let Some(parent) = destination.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut file = File::create(&destination)?;
        io::copy(&mut entry, &mut file)?;
        drop(file);

        #[cfg(unix)]
        if let Some(mode) = mode {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&destination, fs::Permissions::from_mode(mode))?;
        }
    }

    find_exe(target, exe).ok_or(RuntimeError::Archive)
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

/// Finds the executable named `name` anywhere under `root` and returns its
/// `root`-relative path.
fn find_exe(root: &Path, name: &str) -> Option<PathBuf> {
    let absolute = find_named_entry(root, name, 0)?;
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

    let digest_matches =
        pinned().is_none_or(|archive| marker.sha256.eq_ignore_ascii_case(archive.sha256));
    if marker.version != OLLAMA_VERSION || !digest_matches {
        return None;
    }
    marker_exe_path(&runtime_root(data_dir), &marker)?;

    Some(marker)
}

/// Resolves the marker's `exe` and confirms it is this platform's executable.
/// The marker is written by this host's install, so the file name must be the
/// one this host's archive ships.
fn marker_exe_path(root: &Path, marker: &RuntimeMarker) -> Option<PathBuf> {
    let relative = entry_relative_path(&marker.exe)?;
    if relative.file_name().and_then(|value| value.to_str()) != Some(exe_name()) {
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

    /// A pinned row for an in-memory archive. The byte count and digest name the
    /// real asset and are unused by extraction.
    fn fixture_archive(kind: ArchiveKind, exe: &'static str) -> PinnedArchive {
        PinnedArchive {
            file: "fixture",
            bytes: 0,
            sha256: "",
            kind,
            exe,
        }
    }

    /// An uncompressed tar holding `(name, contents, mode)` regular files.
    fn build_tar(entries: &[(&str, &[u8], u32)]) -> Vec<u8> {
        let mut builder = tar::Builder::new(Vec::new());
        for (name, data, mode) in entries {
            let mut header = tar::Header::new_gnu();
            header.set_size(data.len() as u64);
            header.set_mode(*mode);
            header.set_entry_type(tar::EntryType::Regular);
            builder
                .append_data(&mut header, name, *data)
                .expect("a test tar entry should append");
        }
        builder.into_inner().expect("the test tar should finish")
    }

    fn gzip(bytes: &[u8]) -> Vec<u8> {
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        encoder
            .write_all(bytes)
            .expect("the test tar should compress");
        encoder.finish().expect("the gzip stream should finish")
    }

    /// Overwrites the first tar header's 100-byte name field and recomputes its
    /// checksum, so the archive stays well-formed while carrying `name`.
    fn patch_tar_name(bytes: &mut [u8], name: &str) {
        assert!(bytes.len() >= 512, "a tar starts with a 512-byte header");
        assert!(name.len() <= 100, "a name field holds at most 100 bytes");

        bytes[..100].fill(0);
        bytes[..name.len()].copy_from_slice(name.as_bytes());
        bytes[148..156].fill(b' ');

        let sum: u32 = bytes[..512].iter().map(|byte| u32::from(*byte)).sum();
        let checksum = format!("{sum:06o}\0 ");
        bytes[148..156].copy_from_slice(checksum.as_bytes());
    }

    fn unhex(text: &str) -> Vec<u8> {
        assert_eq!(text.len() % 2, 0, "hex text has an odd length");
        text.as_bytes()
            .chunks(2)
            .map(|pair| {
                let pair = std::str::from_utf8(pair).expect("hex text is ASCII");
                u8::from_str_radix(pair, 16).expect("hex text holds only hex digits")
            })
            .collect()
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

        let exe = extract_archive(
            Cursor::new(bytes),
            target,
            &fixture_archive(ArchiveKind::Zip, "ollama.exe"),
            &AtomicBool::new(false),
        )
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

        let exe = extract_archive(
            Cursor::new(bytes),
            target,
            &fixture_archive(ArchiveKind::Zip, "ollama.exe"),
            &AtomicBool::new(false),
        )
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

        let result = extract_archive(
            Cursor::new(bytes),
            &target,
            &fixture_archive(ArchiveKind::Zip, "ollama.exe"),
            &AtomicBool::new(false),
        );

        assert!(matches!(result, Err(RuntimeError::UnsafeEntry)));
        assert!(!root.join("runtime").join("escape.txt").exists());
        assert!(!root.join("escape.txt").exists());
    }

    #[test]
    fn rejects_an_archive_without_the_executable() {
        let temp = TempDir::new("runtime-no-exe");
        let bytes = build_zip(&[("lib/x.dll", b"library")]);

        let result = extract_archive(
            Cursor::new(bytes),
            temp.path(),
            &fixture_archive(ArchiveKind::Zip, "ollama.exe"),
            &AtomicBool::new(false),
        );

        assert!(matches!(result, Err(RuntimeError::Archive)));
    }

    #[test]
    fn extracts_a_targz_archive_and_resolves_the_executable() {
        let temp = TempDir::new("runtime-targz");
        let target = temp.path();
        let tar = build_tar(&[
            ("bin/ollama", b"binary", 0o755),
            ("lib/ollama/libggml-fixture.so", b"library", 0o644),
        ]);

        let exe = extract_archive(
            Cursor::new(gzip(&tar)),
            target,
            &fixture_archive(ArchiveKind::TarGz, "ollama"),
            &AtomicBool::new(false),
        )
        .expect("a gzipped tar should extract");

        assert_eq!(exe, PathBuf::from("bin").join("ollama"));
        assert_eq!(
            fs::read(target.join("bin").join("ollama")).expect("the executable should exist"),
            b"binary"
        );
        assert_eq!(
            fs::read(target.join("lib").join("ollama").join("libggml-fixture.so"))
                .expect("the library should exist"),
            b"library"
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(target.join("bin").join("ollama"))
                .expect("the executable should exist")
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o755, "the executable bit must be kept");
        }
    }

    #[test]
    fn rejects_a_tar_slip_entry_without_writing_outside_the_target() {
        let temp = TempDir::new("runtime-tar-slip");
        let root = temp.path();
        let target = root.join("runtime").join(OLLAMA_VERSION);
        fs::create_dir_all(&target).expect("the target directory should be creatable");
        let mut tar = build_tar(&[("evil.bin", b"escaped", 0o644)]);
        patch_tar_name(&mut tar, "../evil");

        let result = extract_archive(
            Cursor::new(gzip(&tar)),
            &target,
            &fixture_archive(ArchiveKind::TarGz, "ollama"),
            &AtomicBool::new(false),
        );

        assert!(matches!(result, Err(RuntimeError::UnsafeEntry)));
        assert!(!root.join("runtime").join("evil").exists());
        assert!(!root.join("evil").exists());
    }

    #[test]
    fn skips_a_tar_symlink_entry() {
        let temp = TempDir::new("runtime-tar-link");
        let target = temp.path();

        let mut builder = tar::Builder::new(Vec::new());
        let mut link_header = tar::Header::new_gnu();
        link_header.set_entry_type(tar::EntryType::Symlink);
        link_header.set_size(0);
        builder
            .append_link(&mut link_header, "link", "/etc/passwd")
            .expect("the test symlink should append");
        let mut file_header = tar::Header::new_gnu();
        file_header.set_size(6);
        file_header.set_mode(0o755);
        builder
            .append_data(&mut file_header, "bin/ollama", &b"binary"[..])
            .expect("the test executable should append");
        let tar = builder.into_inner().expect("the test tar should finish");

        let exe = extract_archive(
            Cursor::new(gzip(&tar)),
            target,
            &fixture_archive(ArchiveKind::TarGz, "ollama"),
            &AtomicBool::new(false),
        )
        .expect("a symlink should be skipped, not fail the install");

        assert_eq!(exe, PathBuf::from("bin").join("ollama"));
        assert!(target.join("bin").join("ollama").is_file());
        assert!(
            !target.join("link").exists(),
            "a symlink must not be written"
        );
    }

    #[test]
    fn extracts_a_tar_zst_archive() {
        // A zstd frame around a 10 KiB tar holding `bin/ollama` (mode 0755) and
        // `lib/ollama/libggml-fixture.so` (mode 0644). Made once with
        // `tar --format=gnu -cf - bin lib | zstd -19`, so the archive decoder is
        // exercised against a real encoder rather than our own bytes.
        let bytes = unhex(concat!(
            "28b52ffd6000270d0500f206181b80b73a00b0746c5346e80b125f19eca84412fbcce6812174102809e630f248fa4cc28b",
            "039720c86a8756bb82216249b441c06c0f85c6e07264785e635cb488945e08103807ee12113f2625d5bc6a1a2a9351f9ff",
            "574affdf6cb2ce3da4f40a1700990f540fe0060228801bb0813af3c20d6340d540c6c006b080008dfcf5f800d99d3d50",
            "a0da82453d374701b01870a028668ca15a0570ac5cc626e005"
        ));
        let temp = TempDir::new("runtime-tarzst");
        let target = temp.path();

        let exe = extract_archive(
            Cursor::new(bytes),
            target,
            &fixture_archive(ArchiveKind::TarZst, "ollama"),
            &AtomicBool::new(false),
        )
        .expect("a zstd tar should extract");

        assert_eq!(exe, PathBuf::from("bin").join("ollama"));
        assert_eq!(
            fs::read(target.join("bin").join("ollama")).expect("the executable should exist"),
            b"#!/bin/sh\necho researchSpace-fixture\n"
        );
        assert_eq!(
            fs::read(target.join("lib").join("ollama").join("libggml-fixture.so"))
                .expect("the library should exist"),
            b"fixture"
        );
    }

    /// Manual check against a downloaded release asset. Set
    /// `OLLAMA_RUNTIME_ARCHIVE` to the asset path; `OLLAMA_RUNTIME_TARGET_DIR`
    /// keeps the extracted tree, `OLLAMA_RUNTIME_SHA256` also verifies the
    /// source. Never downloaded by the test itself.
    #[test]
    #[ignore = "needs a downloaded release asset in OLLAMA_RUNTIME_ARCHIVE"]
    fn real_archive_installs_its_runtime() {
        let Ok(archive_path) = std::env::var("OLLAMA_RUNTIME_ARCHIVE") else {
            println!("skipping real_archive_installs_its_runtime: OLLAMA_RUNTIME_ARCHIVE is unset");
            return;
        };
        let archive_path = PathBuf::from(archive_path);
        let (kind, exe) = match archive_path.extension().and_then(|value| value.to_str()) {
            Some("zip") => (ArchiveKind::Zip, "ollama.exe"),
            Some("tgz") => (ArchiveKind::TarGz, "ollama"),
            Some("zst") => (ArchiveKind::TarZst, "ollama"),
            other => panic!("unknown release asset extension: {other:?}"),
        };

        let persistent = std::env::var_os("OLLAMA_RUNTIME_TARGET_DIR").map(PathBuf::from);
        let temp;
        let target = match &persistent {
            Some(dir) => {
                fs::create_dir_all(dir)
                    .expect("the requested target directory should be creatable");
                dir.as_path()
            }
            None => {
                temp = TempDir::new("runtime-real-archive");
                temp.path()
            }
        };

        if let Ok(expected) = std::env::var("OLLAMA_RUNTIME_SHA256") {
            let mut source = File::open(&archive_path).expect("the archive should open");
            let mut hasher = Sha256::new();
            let mut buffer = vec![0_u8; 256 * 1024];
            loop {
                let count = source.read(&mut buffer).expect("the archive should read");
                if count == 0 {
                    break;
                }
                hasher.update(&buffer[..count]);
            }
            assert!(
                to_hex(hasher.finalize()).eq_ignore_ascii_case(&expected),
                "the archive digest did not match OLLAMA_RUNTIME_SHA256"
            );
        }

        let file = File::open(&archive_path).expect("the archive should open");
        let started = std::time::Instant::now();
        let exe_relative = extract_archive(
            file,
            target,
            &fixture_archive(kind, exe),
            &AtomicBool::new(false),
        )
        .expect("the real archive should extract");
        let elapsed = started.elapsed();

        let exe_path = target.join(&exe_relative);
        let size = fs::metadata(&exe_path)
            .expect("the extracted executable should exist")
            .len();
        println!(
            "{} extracted in {elapsed:?}; executable {} ({size} bytes)",
            archive_path.display(),
            exe_path.display()
        );
        assert!(size > 0, "the extracted executable should be non-empty");
    }

    #[test]
    fn reads_a_valid_marker_and_resolves_the_executable() {
        let temp = TempDir::new("runtime-marker");
        let root = runtime_root(temp.path());
        let version_dir = root.join(OLLAMA_VERSION);
        fs::create_dir_all(&version_dir).expect("the version directory should be creatable");
        fs::write(version_dir.join(exe_name()), b"binary").expect("the executable should write");
        let marker = RuntimeMarker {
            version: OLLAMA_VERSION.to_string(),
            sha256: pinned()
                .expect("the host has a pinned archive")
                .sha256
                .to_string(),
            exe: format!("{OLLAMA_VERSION}/{}", exe_name()),
            installed_at: "2026-11-22T10:00:00.000Z".to_string(),
        };
        write_marker(&root, &marker).expect("the marker should write");

        assert_eq!(read_marker(temp.path()), Some(marker));
        assert_eq!(
            installed_version(temp.path()),
            Some(OLLAMA_VERSION.to_string())
        );
        assert_eq!(ollama_exe(temp.path()), Some(version_dir.join(exe_name())));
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
                sha256: pinned()
                    .expect("the host has a pinned archive")
                    .sha256
                    .to_string(),
                exe: format!("{OLLAMA_VERSION}/{}", exe_name()),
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
        fs::write(version_dir.join(exe_name()), b"binary").expect("the executable should write");
        write_marker(
            &root,
            &RuntimeMarker {
                version: OLLAMA_VERSION.to_string(),
                sha256: pinned()
                    .expect("the host has a pinned archive")
                    .sha256
                    .to_string(),
                exe: format!("{OLLAMA_VERSION}/{}", exe_name()),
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
        fs::write(version_dir.join(exe_name()), b"binary").expect("the executable should write");
        write_marker(
            &root,
            &RuntimeMarker {
                version: OLLAMA_VERSION.to_string(),
                sha256: pinned()
                    .expect("the host has a pinned archive")
                    .sha256
                    .to_string(),
                exe: format!("{OLLAMA_VERSION}/{}", exe_name()),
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

        set_state(RuntimeState::downloading(archive_bytes()));
        set_progress(1_024, archive_bytes());
        let downloading = state();
        assert_eq!(downloading.phase, RuntimePhase::Downloading);
        assert_eq!(downloading.completed, 1_024);
        assert_eq!(downloading.total, archive_bytes());

        set_state(RuntimeState::extracting(archive_bytes()));
        set_progress(archive_bytes(), archive_bytes());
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
        set_progress(5_000, archive_bytes());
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

    #[test]
    fn maps_errors_to_fixed_user_sentences() {
        for (error, expected) in [
            (RuntimeError::Network, DOWNLOAD_FAILED),
            (RuntimeError::Checksum, CHECKSUM_FAILED),
            (RuntimeError::Archive, EXTRACT_FAILED),
            (RuntimeError::UnsafeEntry, EXTRACT_FAILED),
            (RuntimeError::Marker, INSTALL_FAILED),
            (RuntimeError::Unsupported, UNSUPPORTED_PLATFORM),
        ] {
            let message = error.user_message();
            assert_eq!(message, expected);
            assert!(!message.contains("github.com"));
            assert!(!message.contains("http"));
        }
    }
}
