//! File storage under the app data directory.
//!
//! Layout (`docs/ARCHITECTURE.md` section 12): `<app_data_dir>/sources/<id>/`
//! holds one source's files, with paths derived from ids and never from user
//! file names. `paths` validates ids and resolves them under the root; `atomic`
//! writes files without exposing partial content.

pub mod atomic;
pub mod extraction;
pub mod paths;

pub use paths::{
    source_dir, source_file, split_stored_path, validate_segment, SOURCES_DIR, TEMP_DIR,
};

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use thiserror::Error;

use crate::ingest::hash::{self, FileHash};

/// Canonical name of a source's original PDF under `sources/<id>/`.
pub const ORIGINAL_FILE: &str = "original.pdf";

/// Failures below the command layer. Commands map these to `CommandError`.
#[derive(Debug, Error)]
pub enum StoreError {
    #[error("{0}")]
    Invalid(String),
    #[error("no stored file at {0}")]
    NotFound(String),
    #[error("a file already exists at {0}")]
    Exists(String),
    #[error("{0}")]
    Io(#[from] std::io::Error),
}

/// A file staged under `<root>/tmp` that is removed when it goes out of scope.
///
/// Used for downloaded bytes on their way into the store: the temp file exists
/// only for the duration of one import, and a dropped guard removes it even
/// when the import fails part way.
pub struct StagedFile {
    path: PathBuf,
}

impl StagedFile {
    /// Absolute path of the staged file.
    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for StagedFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// Writer for one app data directory. Cheap to construct per command.
pub struct Store {
    root: PathBuf,
}

impl Store {
    /// Creates `sources/` when missing and canonicalises the root so later
    /// containment checks compare real paths.
    pub fn open(root: impl AsRef<Path>) -> Result<Self, StoreError> {
        let root = root.as_ref();
        std::fs::create_dir_all(root.join(paths::SOURCES_DIR))?;
        let root = root.canonicalize()?;
        Ok(Self { root })
    }

    /// The canonical app data directory this store writes under.
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Creates and returns `<root>/tmp`, the staging directory.
    pub fn temp_dir(&self) -> Result<PathBuf, StoreError> {
        let directory = paths::temp_dir(&self.root)?;
        std::fs::create_dir_all(&directory)?;
        Ok(directory)
    }

    /// Writes `bytes` to `<root>/tmp/<name>` and returns the removal guard.
    ///
    /// `name` is guarded like any other file name, so a caller cannot stage a
    /// file outside the app data directory.
    pub fn stage(&self, name: &str, bytes: &[u8]) -> Result<StagedFile, StoreError> {
        let path = paths::temp_file(&self.root, name)?;
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let staged = StagedFile { path };
        std::fs::write(staged.path(), bytes)?;
        Ok(staged)
    }

    /// Removes staging files older than `max_age`; returns how many went.
    ///
    /// Best effort by design: called once at startup, where a leftover file is
    /// the result of a crash and a file that cannot be read or removed must not
    /// stop the app from starting. Directories are left alone.
    pub fn clean_temp(&self, max_age: Duration) -> usize {
        let Ok(entries) = std::fs::read_dir(self.root.join(TEMP_DIR)) else {
            return 0;
        };

        let now = SystemTime::now();
        let mut removed = 0;
        for entry in entries.flatten() {
            let Ok(metadata) = entry.metadata() else {
                continue;
            };
            if !metadata.is_file() {
                continue;
            }
            let Ok(modified) = metadata.modified() else {
                continue;
            };
            let Ok(age) = now.duration_since(modified) else {
                continue;
            };
            if age > max_age && std::fs::remove_file(entry.path()).is_ok() {
                removed += 1;
            }
        }
        removed
    }

    /// Writes `bytes` to `sources/<id>/<relative>` atomically.
    ///
    /// Returns the path relative to the app data dir, in the form stored in
    /// `source_files.rel_path` (`sources/<id>/original.pdf`).
    pub fn write(&self, id: &str, relative: &str, bytes: &[u8]) -> Result<String, StoreError> {
        let target = paths::source_file(&self.root, id, relative)?;
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)?;
        }
        atomic::write(&target, bytes)?;
        Ok(format!("{}/{}/{}", paths::SOURCES_DIR, id, relative))
    }

    /// Writes `bytes` to `sources/<id>/<relative>`, refusing to replace a file
    /// that is already there.
    ///
    /// For callers that only ever write a fresh id. Replacing stored bytes
    /// would leave every row that describes the old file pointing at content
    /// with a different hash and size.
    pub fn write_new(&self, id: &str, relative: &str, bytes: &[u8]) -> Result<String, StoreError> {
        let target = paths::source_file(&self.root, id, relative)?;
        if target.exists() {
            return Err(StoreError::Exists(format!(
                "{}/{}/{}",
                paths::SOURCES_DIR,
                id,
                relative
            )));
        }
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)?;
        }
        atomic::write(&target, bytes)?;
        Ok(format!("{}/{}/{}", paths::SOURCES_DIR, id, relative))
    }

    /// Copies `source` to `sources/<id>/<relative>` atomically and streams it.
    ///
    /// Returns the path relative to the app data dir, like [`Store::write`].
    pub fn copy_from(&self, id: &str, relative: &str, source: &Path) -> Result<String, StoreError> {
        let target = paths::source_file(&self.root, id, relative)?;
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)?;
        }
        atomic::copy_from(source, &target)?;
        Ok(format!("{}/{}/{}", paths::SOURCES_DIR, id, relative))
    }

    /// Copies `source` to `sources/<id>/<relative>` atomically, hashing the
    /// bytes as they are written.
    ///
    /// Returns the stored path and the digest of exactly the bytes written, so
    /// the recorded hash and size can never describe a different version of the
    /// file than the one the store holds.
    pub fn copy_from_hashed(
        &self,
        id: &str,
        relative: &str,
        source: &Path,
    ) -> Result<(String, FileHash), StoreError> {
        let target = paths::source_file(&self.root, id, relative)?;
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)?;
        }

        let mut digest = None;
        atomic::write_with(&target, |temp| {
            digest = Some(hash::copy_and_hash(source, temp)?);
            Ok(())
        })?;

        let digest = digest.ok_or_else(|| {
            StoreError::Io(std::io::Error::other(
                "the copy finished without producing a digest",
            ))
        })?;
        Ok((
            format!("{}/{}/{}", paths::SOURCES_DIR, id, relative),
            digest,
        ))
    }

    /// Reads `sources/<id>/<relative>`.
    pub fn read(&self, id: &str, relative: &str) -> Result<Vec<u8>, StoreError> {
        let target = paths::source_file(&self.root, id, relative)?;
        match std::fs::read(&target) {
            Ok(bytes) => Ok(bytes),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Err(
                StoreError::NotFound(format!("{}/{}/{}", paths::SOURCES_DIR, id, relative)),
            ),
            Err(error) => Err(error.into()),
        }
    }

    /// Resolves a stored `rel_path` (`sources/<id>/<relative>`) under the root.
    ///
    /// Used by the merge repair and the purge guard, which hold the path a row
    /// already stores rather than the id/relative pair.
    pub fn resolve_stored(&self, rel_path: &str) -> Result<PathBuf, StoreError> {
        let (id, relative) = paths::split_stored_path(rel_path)?;
        paths::source_file(&self.root, id, relative)
    }

    /// Whether the file a stored `rel_path` names is present.
    ///
    /// A malformed path is an error; a well-formed path whose file is missing is
    /// `false`.
    pub fn contains_file(&self, rel_path: &str) -> Result<bool, StoreError> {
        Ok(self.resolve_stored(rel_path)?.is_file())
    }

    /// Removes `sources/<id>` and everything under it. Idempotent: purging an
    /// id that has no directory succeeds.
    pub fn delete_source(&self, id: &str) -> Result<(), StoreError> {
        let directory = paths::source_dir(&self.root, id)?;
        match std::fs::remove_dir_all(&directory) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error.into()),
        }
    }

    /// Total size in bytes of `sources/<id>` and everything under it.
    ///
    /// A missing directory is `0`: a soft-deleted source may already have lost
    /// its files to an earlier purge that failed on the row. The id passes the
    /// same guard as every other store path.
    pub fn source_bytes(&self, id: &str) -> Result<u64, StoreError> {
        let directory = paths::source_dir(&self.root, id)?;
        match directory_size(&directory)? {
            Some(bytes) => Ok(bytes),
            None => Ok(0),
        }
    }
}

/// Recursive size of one directory; `None` when it does not exist.
fn directory_size(directory: &Path) -> Result<Option<u64>, StoreError> {
    let entries = match std::fs::read_dir(directory) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };

    let mut total = 0u64;
    for entry in entries {
        let entry = entry?;
        let metadata = entry.metadata()?;
        total += if metadata.is_dir() {
            directory_size(&entry.path())?.unwrap_or(0)
        } else {
            metadata.len()
        };
    }
    Ok(Some(total))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;

    fn store(prefix: &str) -> (TempDir, Store) {
        let temp = TempDir::new(prefix);
        let store = Store::open(temp.path()).expect("the store should open");
        (temp, store)
    }

    #[test]
    fn round_trips_write_read_and_delete() {
        let (_temp, store) = store("store-round-trip");
        let id = "0192f3a1-7c4b-7d2e-9f00-1a2b3c4d5e6f";

        let path = store
            .write(id, "original.pdf", b"%PDF-1.7 bytes")
            .expect("the write should succeed");
        assert_eq!(path, format!("sources/{id}/original.pdf"));

        let read = store
            .read(id, "original.pdf")
            .expect("the read should succeed");
        assert_eq!(read, b"%PDF-1.7 bytes");

        store.delete_source(id).expect("the delete should succeed");
        assert!(matches!(
            store.read(id, "original.pdf"),
            Err(StoreError::NotFound(_))
        ));
        // Purging twice is harmless.
        store
            .delete_source(id)
            .expect("a second delete should succeed");
    }

    #[test]
    fn sums_the_bytes_under_one_source() {
        let (_temp, store) = store("store-source-bytes");
        let id = "0192f3a1-7c4b-7d2e-9f00-1a2b3c4d5e6f";

        store.write(id, "original.pdf", b"%PDF-1.7").expect("first");
        store.write(id, "brief.json", b"{\"v\":1}").expect("second");

        assert_eq!(
            store.source_bytes(id).expect("the size should be readable"),
            15,
            "an eight-byte file and a seven-byte file"
        );
        assert_eq!(
            store
                .source_bytes("0192f3a1-7c4b-7d2e-9f00-000000000000")
                .expect("an unknown id is not an error"),
            0,
            "a missing directory uses no bytes"
        );
    }

    #[test]
    fn copies_from_hashed_and_reports_the_stored_digest() {
        let (temp, store) = store("store-copy-hashed");
        let id = "0192f3a1-7c4b-7d2e-9f00-1a2b3c4d5e6f";
        let source = temp.join("picked.pdf");
        let bytes = b"%PDF-1.7 copied bytes";
        std::fs::write(&source, bytes).expect("the source should be writable");

        let (rel_path, digest) = store
            .copy_from_hashed(id, "original.pdf", &source)
            .expect("the copy should succeed");

        assert_eq!(rel_path, format!("sources/{id}/original.pdf"));
        let stored = std::fs::read(temp.join(&rel_path)).expect("the copy should exist");
        assert_eq!(
            digest.sha256,
            crate::ingest::hash::hash_bytes(&stored),
            "the digest must describe the bytes the store holds"
        );
        assert_eq!(digest.bytes, stored.len() as u64);

        // The atomic write leaves no temp file next to the target.
        let leftovers: Vec<_> = std::fs::read_dir(temp.join("sources").join(id))
            .expect("the source directory should be readable")
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.file_name().to_string_lossy().contains(".tmp-"))
            .collect();
        assert!(leftovers.is_empty(), "the temp file should be removed");
    }

    #[test]
    fn stages_bytes_under_tmp_and_removes_them_on_drop() {
        let (temp, store) = store("store-stage");
        let staged = store
            .stage("download.pdf", b"%PDF-1.7 staged")
            .expect("the file should stage");

        assert_eq!(
            staged.path().parent(),
            Some(store.temp_dir().expect("tmp should exist").as_path()),
            "staged files live under the store's own tmp/"
        );
        assert_eq!(
            std::fs::read(staged.path()).expect("the staged file should be readable"),
            b"%PDF-1.7 staged"
        );

        drop(staged);
        assert!(
            !temp.path().join("tmp").join("download.pdf").exists(),
            "the guard removes the staged file"
        );
        // The directory itself stays for the next import.
        assert!(store.temp_dir().expect("tmp should exist").is_dir());
    }

    #[test]
    fn stage_refuses_a_name_that_leaves_tmp() {
        let (temp, store) = store("store-stage-name");

        for name in ["../escape.pdf", "nested/download.pdf", "a/b.pdf", ""] {
            assert!(
                store.stage(name, b"x").is_err(),
                "accepted staged name {name:?}"
            );
        }
        assert!(!temp.path().join("escape.pdf").exists());
    }

    #[test]
    fn cleans_only_stale_files_from_tmp() {
        let (temp, store) = store("store-clean-temp");
        let directory = store.temp_dir().expect("tmp should exist");
        let stale = directory.join("stale.pdf");
        let fresh = directory.join("fresh.pdf");
        std::fs::write(&stale, b"old").expect("the stale file should exist");
        std::fs::write(&fresh, b"new").expect("the fresh file should exist");

        // Backdate one file beyond the threshold; the other stays current.
        let old = SystemTime::now() - Duration::from_secs(60 * 60);
        std::fs::File::options()
            .write(true)
            .open(&stale)
            .expect("the stale file should open")
            .set_modified(old)
            .expect("the mtime should be settable");

        let removed = store.clean_temp(Duration::from_secs(30 * 60));

        assert_eq!(removed, 1, "only the stale file is removed");
        assert!(!stale.exists(), "the stale file is gone");
        assert!(fresh.exists(), "a recent staging file is left alone");
        assert!(
            temp.path().join("sources").is_dir(),
            "cleanup never touches the sources tree"
        );
    }

    #[test]
    fn cleaning_missing_tmp_is_a_no_op() {
        let (_temp, store) = store("store-clean-absent");

        assert_eq!(store.clean_temp(Duration::ZERO), 0);
    }

    #[test]
    fn write_new_refuses_an_existing_file() {
        let (_temp, store) = store("store-write-new");
        store
            .write("src-1", "original.pdf", b"first")
            .expect("the first write should succeed");

        let error = store
            .write_new("src-1", "original.pdf", b"second")
            .expect_err("an existing target must be refused");

        assert!(
            matches!(error, StoreError::Exists(_)),
            "unexpected error: {error}"
        );
        assert_eq!(
            store
                .read("src-1", "original.pdf")
                .expect("the stored file should stay readable"),
            b"first"
        );
    }

    #[test]
    fn writes_replace_existing_content_atomically() {
        let (_temp, store) = store("store-replace");
        store
            .write("src-1", "text.json", b"{\"v\":1}")
            .expect("first write");
        store
            .write("src-1", "text.json", b"{\"v\":2}")
            .expect("second write");

        let read = store.read("src-1", "text.json").expect("read");
        assert_eq!(read, b"{\"v\":2}");
    }

    #[test]
    fn rejects_traversal_ids() {
        let (temp, store) = store("store-traversal");

        for id in ["..", "../escape", "..\\escape", "a/b", "sources/../../etc"] {
            assert!(
                matches!(
                    store.write(id, "original.pdf", b"x"),
                    Err(StoreError::Invalid(_))
                ),
                "accepted id {id}"
            );
        }

        // Nothing was written outside the store's sources directory.
        assert!(!temp.path().join("escape").exists());
        assert!(!temp.path().join("original.pdf").exists());
    }

    #[test]
    fn rejects_absolute_ids() {
        let (_temp, store) = store("store-absolute");

        for id in ["/etc/passwd", "C:\\Windows\\System32", "\\\\server\\share"] {
            assert!(
                matches!(
                    store.write(id, "original.pdf", b"x"),
                    Err(StoreError::Invalid(_))
                ),
                "accepted id {id}"
            );
        }
    }

    #[test]
    fn rejects_relative_paths_that_climb_out() {
        let (_temp, store) = store("store-relative");

        for relative in ["../escape.pdf", "nested/../../escape.pdf", ".."] {
            assert!(
                matches!(
                    store.write("src-1", relative, b"x"),
                    Err(StoreError::Invalid(_))
                ),
                "accepted relative path {relative}"
            );
        }
    }
}
