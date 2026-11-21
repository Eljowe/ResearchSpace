//! Atomic replacement of a store file.
//!
//! Bytes are written to `<target>.tmp-<pid>-<counter>` in the target's own
//! directory, flushed and fsynced, and only then renamed over the target. A
//! crash or a failed write therefore leaves either the old target or the new
//! one, never a half-written file, and the temp file is removed on failure.

use std::fs::File;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use super::StoreError;

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Writes `bytes` to `target` atomically.
pub fn write(target: &Path, bytes: &[u8]) -> Result<(), StoreError> {
    write_with(target, |temp| write_temp(temp, bytes))
}

/// Copies `source` to `target` atomically, streaming through a fixed buffer so
/// the file never sits in memory as a whole.
pub fn copy_from(source: &Path, target: &Path) -> Result<(), StoreError> {
    write_with(target, |temp| copy_temp(source, temp))
}

/// The write half of [`write`], split out so a test can inject a failure in the
/// middle of the temp write. The closure receives the temp path.
pub(crate) fn write_with<F>(target: &Path, write_temp: F) -> Result<(), StoreError>
where
    F: FnOnce(&Path) -> io::Result<()>,
{
    let temp = temp_path(target);
    let result = write_temp(&temp).and_then(|()| std::fs::rename(&temp, target));

    match result {
        Ok(()) => Ok(()),
        Err(error) => {
            // Whatever failed, never leave a partial temp file behind.
            let _ = std::fs::remove_file(&temp);
            Err(StoreError::Io(error))
        }
    }
}

fn write_temp(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut file = File::create(path)?;
    file.write_all(bytes)?;
    file.flush()?;
    file.sync_all()
}

fn copy_temp(source: &Path, path: &Path) -> io::Result<()> {
    let mut input = File::open(source)?;
    let mut output = File::create(path)?;
    io::copy(&mut input, &mut output)?;
    output.flush()?;
    output.sync_all()
}

/// `<target>.tmp-<pid>-<counter>`; the counter keeps concurrent writers apart.
fn temp_path(target: &Path) -> PathBuf {
    let mut name = target
        .file_name()
        .map(|name| name.to_os_string())
        .unwrap_or_default();
    let counter = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    name.push(format!(".tmp-{}-{counter}", std::process::id()));
    target.with_file_name(name)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;

    fn temp_files(directory: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(directory)
            .expect("the directory should be readable")
            .filter_map(|entry| {
                let path = entry.ok()?.path();
                let name = path.file_name()?.to_string_lossy().into_owned();
                name.contains(".tmp-").then_some(name)
            })
            .collect();
        names.sort();
        names
    }

    #[test]
    fn replaces_the_target_and_removes_the_temp_file() {
        let temp = TempDir::new("atomic-ok");
        let target = temp.join("original.pdf");

        write(&target, b"first").expect("the first write should succeed");
        write(&target, b"second").expect("the second write should succeed");

        assert_eq!(
            std::fs::read(&target).expect("the target should exist"),
            b"second"
        );
        assert!(temp_files(temp.path()).is_empty());
    }

    #[test]
    fn an_interrupted_write_leaves_no_target_and_no_temp() {
        let temp = TempDir::new("atomic-fail");
        let target = temp.join("original.pdf");

        let error = write_with(&target, |temp_path| {
            // Half the bytes hit disk, then the device fails.
            std::fs::write(temp_path, b"partial")?;
            Err(io::Error::other("disk full"))
        })
        .expect_err("the injected failure should surface");

        assert!(
            matches!(error, StoreError::Io(_)),
            "unexpected error: {error}"
        );
        assert!(!target.exists(), "no partial target file may remain");
        assert!(
            temp_files(temp.path()).is_empty(),
            "the temp file should be removed"
        );
    }

    #[test]
    fn an_interrupted_rewrite_keeps_the_previous_content() {
        let temp = TempDir::new("atomic-keep");
        let target = temp.join("original.pdf");
        write(&target, b"complete").expect("the first write should succeed");

        write_with(&target, |temp_path| {
            std::fs::write(temp_path, b"partial")?;
            Err(io::Error::other("disk full"))
        })
        .expect_err("the injected failure should surface");

        assert_eq!(
            std::fs::read(&target).expect("the old target should survive"),
            b"complete"
        );
        assert!(temp_files(temp.path()).is_empty());
    }
}
