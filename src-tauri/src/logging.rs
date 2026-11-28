//! Redacted local application log (BL-LOG).
//!
//! One line per event, appended as UTF-8 to `<app data>/logs/app-YYYY-MM-DD.log`
//! using the UTC date so a file never splits over a local-time boundary:
//!
//! ```text
//! 2026-11-28T09:41:03Z INFO app started version=0.1.0 schema=8
//! 2026-11-28T09:41:03Z ERROR command E_INTERNAL command failed
//! ```
//!
//! ## Contract
//!
//! - **Redacted.** Messages are cleaned by [`redact`] before they are written:
//!   absolute paths become `<path>`, URLs lose their query and fragment, and
//!   key-shaped tokens become `<redacted>`. Callers still log ids, hashes,
//!   counts, durations and error codes only (`AGENTS.md` section 9,
//!   `docs/ARCHITECTURE.md` section 14): never paper text, titles, quotes,
//!   prompts, notes, or keys.
//! - **Bounded.** At most [`RETAINED_FILES`] daily files are kept; older files
//!   are deleted. A day's file stops accepting lines once it reaches
//!   [`MAX_FILE_BYTES`], so a log burst cannot grow without limit.
//! - **Best effort.** Logging never panics and never fails an operation: a
//!   directory that cannot be created, a full disk, or a locked file is a
//!   silent no-op. A missing logger (as in most unit tests) is a no-op too.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Once, OnceLock};

use crate::clock::{iso_timestamp, now_seconds};

/// Directory of log files under the app data directory.
pub const LOG_DIR_NAME: &str = "logs";
/// Prefix of a daily log file name.
pub const FILE_PREFIX: &str = "app-";
/// Suffix of a daily log file name.
pub const FILE_SUFFIX: &str = ".log";
/// Daily files kept before the oldest is deleted.
pub const RETAINED_FILES: usize = 7;
/// Most bytes one day's file may reach; further lines for that day are dropped.
pub const MAX_FILE_BYTES: u64 = 1024 * 1024;
/// Longest message written, in bytes; longer messages are truncated.
pub const MAX_MESSAGE_BYTES: usize = 512;

/// Severity of a log line.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Level {
    Info,
    Warn,
    Error,
}

impl Level {
    fn as_str(self) -> &'static str {
        match self {
            Self::Info => "INFO",
            Self::Warn => "WARN",
            Self::Error => "ERROR",
        }
    }
}

/// A logger bound to one directory. Cheap to construct; no file is opened
/// until a line is written.
#[derive(Debug, Clone)]
pub struct Logger {
    dir: PathBuf,
}

impl Logger {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into() }
    }

    /// Directory the logger writes into.
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// Appends one line, swallowing every I/O failure.
    pub fn log(&self, level: Level, component: &str, code: Option<&str>, message: &str) {
        let _ = self.try_log(level, component, code, message);
    }

    fn try_log(
        &self,
        level: Level,
        component: &str,
        code: Option<&str>,
        message: &str,
    ) -> std::io::Result<()> {
        fs::create_dir_all(&self.dir)?;
        let (file, timestamp) = self.current_file();

        // The cap is a ceiling, not a rotation point: the app keeps running and
        // the day's remaining events are simply not written.
        let length = fs::metadata(&file).map_or(0, |meta| meta.len());
        if length >= MAX_FILE_BYTES {
            return Ok(());
        }

        let line = format_line(&timestamp, level, component, code, message);
        let mut handle = OpenOptions::new().create(true).append(true).open(&file)?;
        handle.write_all(line.as_bytes())?;

        self.prune();
        Ok(())
    }

    /// Path and UTC timestamp of the file for the current day.
    fn current_file(&self) -> (PathBuf, String) {
        let timestamp = iso_timestamp(now_seconds());
        let date = timestamp.get(0..10).unwrap_or("1970-01-01");
        (
            self.dir.join(format!("{FILE_PREFIX}{date}{FILE_SUFFIX}")),
            timestamp,
        )
    }

    /// Deletes daily files beyond [`RETAINED_FILES`], oldest first.
    fn prune(&self) {
        let Ok(entries) = fs::read_dir(&self.dir) else {
            return;
        };
        let mut names: Vec<String> = entries
            .flatten()
            .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_file()))
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| is_log_file_name(name))
            .collect();
        names.sort();
        let excess = names.len().saturating_sub(RETAINED_FILES);
        for name in names.into_iter().take(excess) {
            let _ = fs::remove_file(self.dir.join(name));
        }
    }
}

/// Process-wide logger, installed once at startup.
static LOGGER: OnceLock<Logger> = OnceLock::new();
/// Guards the panic hook against a second installation.
static PANIC_HOOK: Once = Once::new();

/// Installs the process-wide logger. Later calls are ignored, and nothing is
/// written until the first event.
pub fn init(dir: impl Into<PathBuf>) {
    let _ = LOGGER.set(Logger::new(dir));
}

/// The installed logger, if any.
pub fn logger() -> Option<&'static Logger> {
    LOGGER.get()
}

/// Writes an informational event.
pub fn info(component: &str, message: &str) {
    event(Level::Info, component, None, message);
}

/// Writes a warning with a stable code.
pub fn warn(component: &str, code: &str, message: &str) {
    event(Level::Warn, component, Some(code), message);
}

/// Writes an error with a stable code.
pub fn error(component: &str, code: &str, message: &str) {
    event(Level::Error, component, Some(code), message);
}

/// Writes an event through the installed logger; a no-op when none is set.
pub fn event(level: Level, component: &str, code: Option<&str>, message: &str) {
    if let Some(logger) = LOGGER.get() {
        logger.log(level, component, code, message);
    }
}

/// Records panics by location only.
///
/// The panic payload may contain paper text or a file name, so it is never
/// logged; the source location is enough to identify the crash. The previous
/// hook still runs afterwards, so the default stderr report and backtrace are
/// unchanged. Installing twice is a no-op.
pub fn install_panic_hook() {
    PANIC_HOOK.call_once(|| {
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            error("panic", "PANIC", &panic_message(info));
            previous(info);
        }));
    });
}

/// The log message for one panic: location only, never the payload.
fn panic_message(info: &std::panic::PanicHookInfo<'_>) -> String {
    match info.location() {
        Some(location) => format!(
            "panic at {}:{}:{}",
            location.file(),
            location.line(),
            location.column()
        ),
        None => "panic at an unknown location".to_string(),
    }
}

/// One complete log line, newline included.
fn format_line(
    timestamp: &str,
    level: Level,
    component: &str,
    code: Option<&str>,
    message: &str,
) -> String {
    let component = sanitise_token(component, "unknown");
    let code = match code {
        Some(code) => sanitise_token(code, "-"),
        None => "-".to_string(),
    };
    format!(
        "{timestamp} {} {component} {code} {}\n",
        level.as_str(),
        redact(message)
    )
}

/// Keeps a component or code a single plain token.
fn sanitise_token(value: &str, fallback: &str) -> String {
    let cleaned: String = value
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || matches!(character, '.' | '_' | '-') {
                character
            } else {
                '_'
            }
        })
        .take(48)
        .collect();
    if cleaned.is_empty() {
        fallback.to_string()
    } else {
        cleaned
    }
}

/// Removes content a log must not carry.
///
/// Absolute paths (including Windows drive and UNC paths), URL query strings
/// and fragments, and key-shaped tokens are replaced; control characters are
/// dropped so every event stays on one line; a long message is truncated on a
/// UTF-8 boundary.
///
/// Redaction works token by token, so a path containing a space is hidden only
/// up to that space. Callers therefore never log paths at all; this is the
/// second line of defence, not the first.
pub fn redact(message: &str) -> String {
    let mut output = String::with_capacity(message.len().min(MAX_MESSAGE_BYTES));
    for token in message.split_whitespace() {
        if !output.is_empty() {
            output.push(' ');
        }
        output.push_str(&redact_token(token));
    }
    let output = truncate_bytes(output.trim(), MAX_MESSAGE_BYTES);
    if output.is_empty() {
        "-".to_string()
    } else {
        output
    }
}

fn redact_token(token: &str) -> String {
    // Sentence punctuation around a path or URL is kept, so both the token and
    // the rest of the message read naturally after redaction.
    let core = token.trim_end_matches(['.', ',', ';', ')', ']', '}', '"', '\'']);
    let suffix = &token[core.len()..];

    if looks_like_path(core) {
        return format!("<path>{suffix}");
    }
    if let Some(url) = strip_url_query(core) {
        return format!("{url}{suffix}");
    }
    if is_key_shaped(core) {
        return format!("<redacted>{suffix}");
    }

    let cleaned: String = core
        .chars()
        .filter(|character| !character.is_control())
        .collect();
    format!("{cleaned}{suffix}")
}

/// An absolute Unix, Windows drive, or UNC path.
fn looks_like_path(token: &str) -> bool {
    if token.starts_with('/') {
        return true;
    }
    if token.starts_with("\\\\") {
        return true;
    }
    let bytes = token.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/')
}

/// Drops a URL's query and fragment, keeping scheme, host and path.
fn strip_url_query(token: &str) -> Option<String> {
    let scheme_end = token.find("://")?;
    let rest = &token[scheme_end + 3..];
    let cut = rest.find(['?', '#'])?;
    Some(format!("{}?<redacted>", &token[..scheme_end + 3 + cut]))
}

/// A token that looks like an API key rather than an id or a hash.
fn is_key_shaped(token: &str) -> bool {
    token.starts_with("sk-") && token.len() > 8
}

/// Truncates on a UTF-8 boundary, marking the cut.
fn truncate_bytes(value: &str, max: usize) -> String {
    if value.len() <= max {
        return value.to_string();
    }
    let mut end = max.saturating_sub(3);
    while !value.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}...", &value[..end])
}

/// Whether `name` is exactly `app-YYYY-MM-DD.log`.
fn is_log_file_name(name: &str) -> bool {
    let Some(stem) = name
        .strip_prefix(FILE_PREFIX)
        .and_then(|rest| rest.strip_suffix(FILE_SUFFIX))
    else {
        return false;
    };
    let bytes = stem.as_bytes();
    bytes.len() == 10
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes
            .iter()
            .enumerate()
            .all(|(index, byte)| index == 4 || index == 7 || byte.is_ascii_digit())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;

    fn log_files(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(dir)
            .expect("the log directory should be readable")
            .flatten()
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| is_log_file_name(name))
            .collect();
        names.sort();
        names
    }

    #[test]
    fn formats_a_line_with_utc_timestamp_level_component_code_and_message() {
        assert_eq!(
            format_line(
                "2026-11-28T09:41:03Z",
                Level::Warn,
                "maintenance",
                Some("purge"),
                "purged 2 source(s), 0 failed"
            ),
            "2026-11-28T09:41:03Z WARN maintenance purge purged 2 source(s), 0 failed\n"
        );
        assert_eq!(
            format_line("2026-11-28T09:41:03Z", Level::Info, "app", None, "started"),
            "2026-11-28T09:41:03Z INFO app - started\n"
        );
        // A component or code cannot break the one-line format.
        assert_eq!(
            format_line(
                "2026-11-28T09:41:03Z",
                Level::Error,
                "bad name",
                Some("a\nb"),
                "x"
            ),
            "2026-11-28T09:41:03Z ERROR bad_name a_b x\n"
        );
    }

    #[test]
    fn writes_one_line_to_the_utc_dated_file() {
        let temp = TempDir::new("logging-write");
        let logger = Logger::new(temp.join(LOG_DIR_NAME));

        logger.log(Level::Info, "app", None, "started version=0.1.0 schema=8");

        let names = log_files(&temp.join(LOG_DIR_NAME));
        assert_eq!(names.len(), 1, "one daily file is enough");
        assert!(
            names[0].starts_with(FILE_PREFIX) && names[0].ends_with(FILE_SUFFIX),
            "unexpected file name {}",
            names[0]
        );
        let body = fs::read_to_string(temp.join(LOG_DIR_NAME).join(&names[0]))
            .expect("the log should be UTF-8");
        assert_eq!(body.lines().count(), 1);
        assert!(
            body.contains(" INFO app - started version=0.1.0 schema=8"),
            "{body}"
        );
        assert!(body.ends_with('\n'));
    }

    #[test]
    fn an_unwritable_directory_is_a_silent_no_op() {
        let temp = TempDir::new("logging-unwritable");
        let blocker = temp.join("not-a-directory");
        fs::write(&blocker, b"a file, not a folder").expect("the blocker should be written");

        // The parent is a file, so `create_dir_all` fails; logging must neither
        // panic nor surface the failure.
        Logger::new(blocker.join(LOG_DIR_NAME)).log(Level::Error, "app", Some("E_IO"), "failed");
    }

    #[test]
    fn stops_writing_when_the_days_file_reaches_the_size_cap() {
        let temp = TempDir::new("logging-cap");
        let logger = Logger::new(temp.path());
        fs::create_dir_all(temp.path()).expect("the log directory should exist");

        let (file, _timestamp) = logger.current_file();
        fs::write(&file, vec![b'x'; MAX_FILE_BYTES as usize])
            .expect("the capped file should exist");
        let before = fs::metadata(&file)
            .expect("the file should have metadata")
            .len();
        assert_eq!(before, MAX_FILE_BYTES);

        logger.log(Level::Info, "app", None, "this line is dropped");

        assert_eq!(
            fs::metadata(&file)
                .expect("the file should have metadata")
                .len(),
            MAX_FILE_BYTES,
            "the file may not grow past the cap"
        );
    }

    #[test]
    fn keeps_seven_daily_files_and_deletes_the_oldest() {
        let temp = TempDir::new("logging-retention");
        let logger = Logger::new(temp.path());
        fs::create_dir_all(temp.path()).expect("the log directory should exist");
        for day in 1..=9 {
            fs::write(
                temp.join(&format!("{FILE_PREFIX}2026-01-0{day}{FILE_SUFFIX}")),
                b"line\n",
            )
            .expect("a daily file should be written");
        }
        fs::write(temp.join("notes.txt"), b"not a log").expect("a decoy should exist");
        fs::write(
            temp.join(&format!("{FILE_PREFIX}2026-01-10.txt")),
            b"not a log",
        )
        .expect("a lookalike should exist");

        logger.prune();

        let names = log_files(temp.path());
        assert_eq!(
            names.len(),
            RETAINED_FILES,
            "seven files are retained: {names:?}"
        );
        assert!(!names.contains(&format!("{FILE_PREFIX}2026-01-01{FILE_SUFFIX}")));
        assert!(!names.contains(&format!("{FILE_PREFIX}2026-01-02{FILE_SUFFIX}")));
        assert!(names.contains(&format!("{FILE_PREFIX}2026-01-09{FILE_SUFFIX}")));
        assert!(
            temp.join("notes.txt").is_file(),
            "decoy files are left alone"
        );
        let lookalike = format!("{FILE_PREFIX}2026-01-10.txt");
        assert!(temp.join(&lookalike).is_file());
    }

    #[test]
    fn redacts_paths_urls_and_keys_and_keeps_one_line() {
        let cases = [
            (
                // A space ends the path token, so the tail stays; callers
                // must not log a path in the first place.
                "failed to write C:\\Users\\Joel\\My Paper.pdf",
                "failed to write <path> Paper.pdf",
            ),
            (
                "open /home/joel/Thesis notes.md failed",
                "open <path> notes.md failed",
            ),
            (
                "nothing at \\\\server\\share\\paper.pdf",
                "nothing at <path>",
            ),
            (
                "GET https://example.org/file.pdf?token=abc&x=1 failed",
                "GET https://example.org/file.pdf?<redacted> failed",
            ),
            (
                "GET https://example.org/file.pdf#page=3 failed",
                "GET https://example.org/file.pdf?<redacted> failed",
            ),
            (
                "key sk-live-0123456789 was rejected",
                "key <redacted> was rejected",
            ),
            ("first line\nsecond\tline\r", "first line second line"),
            ("", "-"),
        ];
        for (input, expected) in cases {
            assert_eq!(redact(input), expected, "input: {input:?}");
        }
    }

    #[test]
    fn truncates_a_long_message_on_a_utf8_boundary() {
        let message = "é".repeat(MAX_MESSAGE_BYTES);
        let redacted = redact(&message);
        assert!(redacted.len() <= MAX_MESSAGE_BYTES);
        assert!(redacted.ends_with("..."), "the cut is marked");
        assert!(redacted.is_char_boundary(redacted.len()));
    }
}
