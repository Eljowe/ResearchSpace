//! Store path resolution and validation.
//!
//! Every stored file lives at `<app_data_dir>/sources/<id>/<relative path>`.
//! Ids and relative names are the only user-influenced part of that path, so
//! both are validated against a character allowlist and the resolved path is
//! checked to stay under the app data directory (with `canonicalize` once the
//! parent exists, which also catches junctions and symlinks).

use std::path::{Path, PathBuf};

use super::StoreError;

/// Directory holding one subdirectory per source under the app data dir.
pub const SOURCES_DIR: &str = "sources";

/// Directory holding short-lived staging files inside the app data directory.
///
/// Downloads are written here before the normal import path copies them into
/// `sources/`, so no temporary file ever lands outside the app's own folder.
pub const TEMP_DIR: &str = "tmp";

/// Longest accepted id or file-name segment.
pub const MAX_SEGMENT_LEN: usize = 128;

/// Validates a source id: ASCII alphanumerics, `-`, `_`, 1-64 characters.
///
/// UUIDv7 ids satisfy this; separators, dots, drive prefixes and `..` do not.
pub fn validate_segment(value: &str, field: &str) -> Result<(), StoreError> {
    if value.is_empty() {
        return Err(StoreError::Invalid(format!(
            "the {field} must not be empty"
        )));
    }
    if value.len() > 64 {
        return Err(StoreError::Invalid(format!(
            "the {field} must be at most 64 characters"
        )));
    }
    if value.contains('/') || value.contains('\\') {
        return Err(StoreError::Invalid(format!(
            "the {field} must not contain a path separator"
        )));
    }
    if value.contains("..") || value == "." {
        return Err(StoreError::Invalid(format!(
            "the {field} must not contain a parent reference"
        )));
    }
    let allowed = value
        .chars()
        .all(|character| character.is_ascii_alphanumeric() || character == '-' || character == '_');
    if !allowed {
        return Err(StoreError::Invalid(format!(
            "the {field} must contain only letters, digits, \"-\" or \"_\""
        )));
    }
    Ok(())
}

/// Validates one file name: no separators, not `.` or `..`, may contain a dot
/// for extensions such as `original.pdf`.
pub fn validate_file_name(value: &str, field: &str) -> Result<(), StoreError> {
    if value.is_empty() {
        return Err(StoreError::Invalid(format!(
            "the {field} must not be empty"
        )));
    }
    if value.len() > MAX_SEGMENT_LEN {
        return Err(StoreError::Invalid(format!(
            "the {field} must be at most {MAX_SEGMENT_LEN} characters"
        )));
    }
    if value == "." || value == ".." || value.contains('/') || value.contains('\\') {
        return Err(StoreError::Invalid(format!(
            "the {field} must not be a path or a parent reference"
        )));
    }
    let allowed = value.chars().all(|character| {
        character.is_ascii_alphanumeric()
            || character == '-'
            || character == '_'
            || character == '.'
    });
    if !allowed {
        return Err(StoreError::Invalid(format!(
            "the {field} must contain only letters, digits, \".\", \"-\" or \"_\""
        )));
    }
    Ok(())
}

/// Validates a `/`-separated relative path such as `original.pdf`.
pub fn validate_relative_path(value: &str) -> Result<(), StoreError> {
    if value.is_empty() {
        return Err(StoreError::Invalid(
            "the relative path must not be empty".to_string(),
        ));
    }
    for segment in value.split('/') {
        validate_file_name(segment, "relative path segment")?;
    }
    Ok(())
}

/// Splits a stored `rel_path` into its source id and relative halves.
///
/// `source_files.rel_path` has the form `sources/<id>/<relative>`; both halves
/// pass the same guards as [`source_file`], so a row that names some other
/// source's directory is still a safe path, just not the expected one.
pub fn split_stored_path(rel_path: &str) -> Result<(&str, &str), StoreError> {
    let rest = rel_path
        .strip_prefix(SOURCES_DIR)
        .and_then(|rest| rest.strip_prefix('/'))
        .ok_or_else(|| {
            StoreError::Invalid(format!("the stored path {rel_path} is not under sources/"))
        })?;
    let (id, relative) = rest
        .split_once('/')
        .ok_or_else(|| StoreError::Invalid(format!("the stored path {rel_path} names no file")))?;
    validate_segment(id, "source id")?;
    validate_relative_path(relative)?;
    Ok((id, relative))
}

/// `<root>/tmp`, the staging directory. May not exist yet.
pub fn temp_dir(root: &Path) -> Result<PathBuf, StoreError> {
    let candidate = root.join(TEMP_DIR);
    ensure_within(root, &candidate)?;
    Ok(candidate)
}

/// `<root>/tmp/<name>`; the name passes the same guard as a file name.
pub fn temp_file(root: &Path, name: &str) -> Result<PathBuf, StoreError> {
    validate_file_name(name, "staged file name")?;
    let candidate = temp_dir(root)?.join(name);
    ensure_within(root, &candidate)?;
    Ok(candidate)
}

/// `<root>/sources/<id>`.
pub fn source_dir(root: &Path, id: &str) -> Result<PathBuf, StoreError> {
    validate_segment(id, "source id")?;
    let candidate = root.join(SOURCES_DIR).join(id);
    ensure_within(root, &candidate)?;
    Ok(candidate)
}

/// `<root>/sources/<id>/<relative>`.
pub fn source_file(root: &Path, id: &str, relative: &str) -> Result<PathBuf, StoreError> {
    validate_relative_path(relative)?;
    let dir = source_dir(root, id)?;
    let candidate = dir.join(relative);
    ensure_within(root, &candidate)?;
    Ok(candidate)
}

/// Rejects a candidate that resolves outside `root`.
///
/// The lexical check runs first; when the parent exists, canonical paths are
/// compared too so a junction or symlinked directory cannot escape.
fn ensure_within(root: &Path, candidate: &Path) -> Result<(), StoreError> {
    if !candidate.starts_with(root) {
        return Err(StoreError::Invalid(
            "the resolved path escapes the app data directory".to_string(),
        ));
    }

    if let Some(parent) = candidate.parent() {
        if parent.exists() {
            let canonical_parent = parent.canonicalize()?;
            let canonical_root = root.canonicalize()?;
            if !canonical_parent.starts_with(&canonical_root) {
                return Err(StoreError::Invalid(
                    "the resolved path escapes the app data directory".to_string(),
                ));
            }
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;

    #[test]
    fn accepts_uuid_like_and_simple_segments() {
        for id in [
            "0192f3a1-7c4b-7d2e-9f00-1a2b3c4d5e6f",
            "src-1",
            "Paper_2024",
            "a",
        ] {
            assert!(validate_segment(id, "source id").is_ok(), "rejected {id}");
        }
    }

    #[test]
    fn rejects_traversal_and_separator_ids() {
        for id in [
            "..",
            "../escape",
            "..\\escape",
            "sources/../../etc",
            "a/b",
            "a\\b",
        ] {
            assert!(validate_segment(id, "source id").is_err(), "accepted {id}");
        }
    }

    #[test]
    fn rejects_absolute_ids() {
        for id in [
            "/etc/passwd",
            "C:\\Windows\\System32",
            "\\\\server\\share",
            "c:temp",
        ] {
            assert!(validate_segment(id, "source id").is_err(), "accepted {id}");
        }
    }

    #[test]
    fn rejects_ids_with_other_characters_or_an_empty_value() {
        for id in ["", "has space", "dot.dot", "naïve", "a".repeat(65).as_str()] {
            assert!(validate_segment(id, "source id").is_err(), "accepted {id}");
        }
    }

    #[test]
    fn resolves_files_under_the_sources_directory() {
        let temp = TempDir::new("paths");
        let root = temp.path();

        let file = source_file(root, "src-1", "original.pdf").expect("a safe path should resolve");
        assert_eq!(
            file,
            root.join("sources").join("src-1").join("original.pdf")
        );

        let nested = source_file(root, "src-1", "text/pages.json").expect("a nested path is safe");
        assert!(nested.starts_with(root.join("sources").join("src-1")));
    }

    #[test]
    fn resolves_staging_files_under_the_temp_directory() {
        let temp = TempDir::new("paths-temp");
        let root = temp.path();

        assert_eq!(
            temp_dir(root).expect("the temp dir should resolve"),
            root.join("tmp")
        );
        assert_eq!(
            temp_file(root, "download.pdf").expect("a safe staged file should resolve"),
            root.join("tmp").join("download.pdf")
        );

        for name in ["../escape.pdf", "nested/download.pdf", "..", "/abs.pdf", ""] {
            assert!(
                temp_file(root, name).is_err(),
                "accepted staged name {name:?}"
            );
        }
    }

    #[test]
    fn splits_a_stored_path_and_refuses_one_outside_sources() {
        assert_eq!(
            split_stored_path("sources/src-1/original.pdf").expect("a safe path splits"),
            ("src-1", "original.pdf")
        );
        assert_eq!(
            split_stored_path("sources/src-1/text/pages.json").expect("a nested path splits"),
            ("src-1", "text/pages.json")
        );

        for value in [
            "",
            "original.pdf",
            "sources",
            "sources/",
            "sources/src-1",
            "sources/../escape.pdf",
            "elsewhere/src-1/original.pdf",
            "sources/src-1/../escape.pdf",
        ] {
            assert!(split_stored_path(value).is_err(), "accepted {value:?}");
        }
    }

    #[test]
    fn rejects_relative_paths_that_climb_out() {
        let temp = TempDir::new("paths-relative");
        let root = temp.path();

        for relative in [
            "../escape.pdf",
            "nested/../../escape.pdf",
            "",
            ".",
            "..",
            "/abs.pdf",
        ] {
            assert!(
                source_file(root, "src-1", relative).is_err(),
                "accepted {relative}"
            );
        }
    }

    #[test]
    fn rejects_a_candidate_outside_the_root() {
        // A junction needs privileges on Windows, so exercise the lexical guard
        // that runs before the canonical comparison on every platform.
        let temp = TempDir::new("paths-escape");
        let root = temp.path();
        let sibling = root
            .parent()
            .expect("the temp directory should have a parent")
            .join("researchspace-outside.pdf");

        assert!(ensure_within(root, &sibling).is_err());
        assert!(ensure_within(root, &root.join("inside.pdf")).is_ok());
    }
}
