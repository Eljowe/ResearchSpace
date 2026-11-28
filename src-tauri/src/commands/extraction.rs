//! Extraction cache commands (TASKS M8-02).
//!
//! The renderer extracts a PDF once and stores the result here; reopening the
//! source reads it back instead of re-running pdf.js (and, once OCR lands,
//! instead of re-recognising pages). The two files and the cache key live in
//! `src-tauri/src/store/extraction.rs`: `text.json` and `layout.json` under
//! `sources/<id>/`, keyed by `sha256(extractorVersion + "\0" + content_hash)`.
//!
//! The blobs are opaque `serde_json::Value`s: the JSON shape belongs to the
//! renderer's zod schemas, and Rust only stamps the envelope's key and version.
//!
//! - `extraction_cache_read(sourceId, extractorVersion)` returns either
//!   `{ state: "hit", extractHash, text, layout }` or
//!   `{ state: "miss", reason }` with a reason of `not-found`, `version`,
//!   `hash`, `malformed`, `too-large`, or `no-hash`.
//! - `extraction_cache_write(sourceId, extractorVersion, text, layout)` returns
//!   `{ extractHash }`.
//!
//! Both results are mirrored by `extractionCacheReadSchema` and
//! `extractionCacheWriteResultSchema` in `src/services/pdf/extractionCache.ts`.

use serde::Serialize;
use serde_json::{json, Value};
use tauri::State;

use crate::commands::store::open_store;
use crate::db::sources::{self, SourceContentHash};
use crate::db::{Db, DbError};
use crate::error::CommandError;
use crate::store::extraction::{self, CacheLookup, CacheMissReason, ExtractionCacheError};
use crate::store::{paths, Store};

/// Longest accepted extractor version, in characters.
pub const EXTRACTOR_VERSION_MAX_CHARS: usize = 120;

/// `extraction_cache_read` result. Mirrors `extractionCacheReadSchema` in
/// `src/services/pdf/extractionCache.ts`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum ExtractionCacheRead {
    Hit {
        #[serde(rename = "extractHash")]
        extract_hash: String,
        text: Value,
        layout: Value,
    },
    Miss {
        reason: MissReason,
    },
}

/// Why a read returned no extraction. Serialised kebab-case so the renderer's
/// zod enum matches the string verbatim.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum MissReason {
    /// One or both cache files are missing for the expected key.
    NotFound,
    /// The stored entry was written by another extractor version.
    Version,
    /// Both halves exist but their keys disagree, or neither is the expected key.
    Hash,
    /// A cache file does not parse as an envelope.
    Malformed,
    /// A cache file is larger than its documented cap.
    TooLarge,
    /// The source has no `content_hash`, so no key can be computed.
    NoHash,
}

impl From<CacheMissReason> for MissReason {
    fn from(reason: CacheMissReason) -> Self {
        match reason {
            CacheMissReason::NotFound => Self::NotFound,
            CacheMissReason::Version => Self::Version,
            CacheMissReason::Hash => Self::Hash,
            CacheMissReason::Malformed => Self::Malformed,
            CacheMissReason::TooLarge => Self::TooLarge,
        }
    }
}

/// `extraction_cache_write` result; mirrors `extractionCacheWriteResultSchema`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractionCacheWrite {
    pub extract_hash: String,
}

#[tauri::command]
pub fn extraction_cache_read(
    app: tauri::AppHandle,
    db: State<'_, Db>,
    source_id: String,
    extractor_version: String,
) -> Result<ExtractionCacheRead, CommandError> {
    let store = open_store(&app)?;
    read_into(db.inner(), &store, &source_id, &extractor_version)
}

#[tauri::command]
pub fn extraction_cache_write(
    app: tauri::AppHandle,
    db: State<'_, Db>,
    source_id: String,
    extractor_version: String,
    text: Value,
    layout: Value,
) -> Result<ExtractionCacheWrite, CommandError> {
    let store = open_store(&app)?;
    write_into(
        db.inner(),
        &store,
        &source_id,
        &extractor_version,
        text,
        layout,
    )
}

/// Validates the arguments and returns the cached extraction, or the reason it
/// is not usable. The source's hash is read from SQLite; the store does the rest.
pub(crate) fn read_into(
    db: &Db,
    store: &Store,
    source_id: &str,
    extractor_version: &str,
) -> Result<ExtractionCacheRead, CommandError> {
    let source_id = validate_source_id(source_id)?;
    let extractor_version = validate_extractor_version(extractor_version)?;

    let content_hash = match live_content_hash(db, source_id)? {
        SourceContentHash::Unknown => {
            return Err(CommandError::not_found(format!(
                "No live source with id {source_id}."
            )))
        }
        SourceContentHash::Absent => {
            return Ok(ExtractionCacheRead::Miss {
                reason: MissReason::NoHash,
            })
        }
        SourceContentHash::Hash(hash) => hash,
    };

    let lookup = extraction::read(store, source_id, extractor_version, &content_hash)?;
    Ok(match lookup {
        CacheLookup::Hit(entry) => ExtractionCacheRead::Hit {
            extract_hash: entry.extract_hash,
            text: entry.text,
            layout: entry.layout,
        },
        CacheLookup::Miss(reason) => ExtractionCacheRead::Miss {
            reason: reason.into(),
        },
    })
}

/// Validates the arguments, checks the source has a file hash, then writes both
/// halves through the store and returns the cache key.
pub(crate) fn write_into(
    db: &Db,
    store: &Store,
    source_id: &str,
    extractor_version: &str,
    text: Value,
    layout: Value,
) -> Result<ExtractionCacheWrite, CommandError> {
    let source_id = validate_source_id(source_id)?;
    let extractor_version = validate_extractor_version(extractor_version)?;
    let text = require_object(text, "text")?;
    let layout = require_object(layout, "layout")?;

    let content_hash = match live_content_hash(db, source_id)? {
        SourceContentHash::Unknown => {
            return Err(CommandError::not_found(format!(
                "No live source with id {source_id}."
            )))
        }
        SourceContentHash::Absent => {
            return Err(CommandError::validation(
                "Only a source with a stored PDF can cache an extraction.",
            )
            .with_details(json!({ "field": "sourceId" })))
        }
        SourceContentHash::Hash(hash) => hash,
    };

    let extract_hash = extraction::write(
        store,
        source_id,
        extractor_version,
        &content_hash,
        &text,
        &layout,
    )?;

    Ok(ExtractionCacheWrite { extract_hash })
}

fn validate_source_id(source_id: &str) -> Result<&str, CommandError> {
    let source_id = source_id.trim();
    paths::validate_segment(source_id, "source id").map_err(|error| {
        CommandError::validation(format!("That source id is not valid: {error}."))
            .with_details(json!({ "field": "sourceId" }))
    })?;
    Ok(source_id)
}

/// The renderer owns the version format. It composes an OCR-merged extraction's
/// version as `<base>+ocr:<engine>/<pipeline>` (`src/lib/ocr/merge.ts`), so `:`
/// and `/` are part of the contract; the value is hashed into the cache key and
/// never used in a path.
fn validate_extractor_version(value: &str) -> Result<&str, CommandError> {
    let length = value.chars().count();
    let allowed = value.chars().all(|character| {
        character.is_ascii_alphanumeric()
            || matches!(character, '.' | '_' | '+' | '@' | '-' | ':' | '/')
    });
    if !(1..=EXTRACTOR_VERSION_MAX_CHARS).contains(&length) || !allowed {
        return Err(CommandError::validation(format!(
            "The extractor version must be 1-{EXTRACTOR_VERSION_MAX_CHARS} characters of letters, digits, or \"._+@-:/\"."
        ))
        .with_details(json!({ "field": "extractorVersion" })));
    }
    Ok(value)
}

/// The payload shape is the renderer's; Rust only insists on a JSON object, so
/// the envelope stays an object and the renderer's schema sees what it wrote.
fn require_object(value: Value, field: &str) -> Result<Value, CommandError> {
    if value.is_object() {
        return Ok(value);
    }
    Err(CommandError::validation(format!(
        "The extraction {field} payload must be a JSON object."
    ))
    .with_details(json!({ "field": field })))
}

fn live_content_hash(db: &Db, source_id: &str) -> Result<SourceContentHash, CommandError> {
    db.with_connection(|connection| sources::find_live_source_content_hash(connection, source_id))
        .map_err(database_error)
}

fn database_error(error: DbError) -> CommandError {
    CommandError::internal("The library database could not complete the request.")
        .with_details(json!({ "reason": error.to_string() }))
}

impl From<ExtractionCacheError> for CommandError {
    fn from(error: ExtractionCacheError) -> Self {
        match error {
            ExtractionCacheError::Invalid(message) => CommandError::validation(message),
            ExtractionCacheError::TooLarge { file, bytes, max } => CommandError::validation(
                format!("The extraction {file} payload is {bytes} bytes; the cap is {max}."),
            )
            .with_details(json!({ "field": "payload" })),
            ExtractionCacheError::Io(source) => CommandError::io(source.to_string()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::import::{import_pdf_into, ImportResult};
    use crate::error::ErrorCode;
    use crate::testing::TempDir;
    use std::fs;

    const VERSION: &str = "pdfjs-dist@5.v1";

    struct CacheEnv {
        temp: TempDir,
        db: Db,
        store: Store,
    }

    impl CacheEnv {
        fn new(prefix: &str) -> Self {
            let temp = TempDir::new(prefix);
            let db = Db::open(temp.join("researchspace.db")).expect("the database should open");
            let store = Store::open(temp.path()).expect("the store should open");
            Self { temp, db, store }
        }

        /// Imports one synthetic PDF and returns its id.
        fn import(&self) -> String {
            let path = self.temp.join("paper.pdf");
            let bytes: &[u8] = b"%PDF-1.4\n\
1 0 obj\n<< /Type /Catalog >>\nendobj\n\
trailer\n<< /Root 1 0 R >>\n%%EOF\n";
            fs::write(&path, bytes).expect("the fixture should be writable");

            let result = import_pdf_into(&self.db, &self.store, &path)
                .expect("the synthetic PDF should import");
            let ImportResult::Imported { source_id, .. } = result else {
                panic!("expected a fresh import, got {result:?}");
            };
            source_id
        }
    }

    fn text_payload() -> Value {
        json!({
            "extractorVersion": VERSION,
            "docText": "hello",
            "pages": [{ "page": 1, "charStart": 0, "charEnd": 5 }],
            "warnings": [],
        })
    }

    fn layout_payload() -> Value {
        json!({
            "pageCount": 1,
            "pages": [{ "page": 1, "width": 10.0, "height": 10.0 }],
            "items": [],
        })
    }

    #[test]
    fn a_written_extraction_is_read_back_as_a_hit_with_the_same_payloads() {
        let env = CacheEnv::new("extraction-cache-hit");
        let source_id = env.import();

        let written = write_into(
            &env.db,
            &env.store,
            &source_id,
            VERSION,
            text_payload(),
            layout_payload(),
        )
        .expect("the write should succeed");
        assert_eq!(written.extract_hash.len(), 64);

        let read =
            read_into(&env.db, &env.store, &source_id, VERSION).expect("the read should succeed");
        assert_eq!(
            read,
            ExtractionCacheRead::Hit {
                extract_hash: written.extract_hash,
                text: text_payload(),
                layout: layout_payload(),
            }
        );
    }

    #[test]
    fn an_ocr_composed_extractor_version_is_cached_and_read_back() {
        // BL-OCR: the renderer composes `pdfjs-dist@6.v1+ocr:tesseract/v1` for a
        // merged extraction; rejecting `:` or `/` made every post-OCR cache
        // write fail, so reopening re-ran the OCR.
        let env = CacheEnv::new("extraction-cache-ocr-version");
        let source_id = env.import();
        let version = "pdfjs-dist@6.v1+ocr:tesseract/v1";

        let written = write_into(
            &env.db,
            &env.store,
            &source_id,
            version,
            text_payload(),
            layout_payload(),
        )
        .expect("the OCR-composed version must be writable");

        let read =
            read_into(&env.db, &env.store, &source_id, version).expect("the read should succeed");
        assert_eq!(
            read,
            ExtractionCacheRead::Hit {
                extract_hash: written.extract_hash,
                text: text_payload(),
                layout: layout_payload(),
            }
        );
    }

    #[test]
    fn a_different_extractor_version_is_a_version_miss() {
        let env = CacheEnv::new("extraction-cache-version");
        let source_id = env.import();
        write_into(
            &env.db,
            &env.store,
            &source_id,
            VERSION,
            text_payload(),
            layout_payload(),
        )
        .expect("the write should succeed");

        let read = read_into(&env.db, &env.store, &source_id, "pdfjs-dist@6.v1")
            .expect("the read should succeed");

        assert_eq!(
            read,
            ExtractionCacheRead::Miss {
                reason: MissReason::Version
            }
        );
    }

    #[test]
    fn a_truncated_cache_file_is_a_malformed_miss() {
        let env = CacheEnv::new("extraction-cache-truncated");
        let source_id = env.import();
        write_into(
            &env.db,
            &env.store,
            &source_id,
            VERSION,
            text_payload(),
            layout_payload(),
        )
        .expect("the write should succeed");

        let path = env.temp.join(&format!("sources/{source_id}/text.json"));
        let bytes = fs::read(&path).expect("the cache file should be readable");
        fs::write(&path, &bytes[..bytes.len() / 2]).expect("the truncation should be writable");

        let read =
            read_into(&env.db, &env.store, &source_id, VERSION).expect("the read should succeed");

        assert_eq!(
            read,
            ExtractionCacheRead::Miss {
                reason: MissReason::Malformed
            }
        );
    }

    #[test]
    fn a_tampered_hash_is_a_hash_miss() {
        let env = CacheEnv::new("extraction-cache-tampered");
        let source_id = env.import();
        write_into(
            &env.db,
            &env.store,
            &source_id,
            VERSION,
            text_payload(),
            layout_payload(),
        )
        .expect("the write should succeed");

        let path = env.temp.join(&format!("sources/{source_id}/text.json"));
        let tampered = json!({
            "extractHash": "0".repeat(64),
            "extractorVersion": VERSION,
            "payload": text_payload(),
        });
        fs::write(
            &path,
            serde_json::to_vec(&tampered).expect("should serialise"),
        )
        .expect("the tampered file should be writable");

        let read =
            read_into(&env.db, &env.store, &source_id, VERSION).expect("the read should succeed");

        assert_eq!(
            read,
            ExtractionCacheRead::Miss {
                reason: MissReason::Hash
            }
        );
    }

    #[test]
    fn an_unknown_source_is_not_found_for_both_commands() {
        let env = CacheEnv::new("extraction-cache-unknown");

        let read = read_into(
            &env.db,
            &env.store,
            "0192f3a1-7c4b-7d2e-9f00-1a2b3c4d5e6f",
            VERSION,
        )
        .expect_err("an unknown source must be reported");
        assert_eq!(read.code, ErrorCode::NotFound);

        let write = write_into(
            &env.db,
            &env.store,
            "0192f3a1-7c4b-7d2e-9f00-1a2b3c4d5e6f",
            VERSION,
            text_payload(),
            layout_payload(),
        )
        .expect_err("an unknown source must be reported");
        assert_eq!(write.code, ErrorCode::NotFound);
    }

    #[test]
    fn a_source_without_a_file_hash_is_a_no_hash_miss_and_cannot_be_written() {
        let env = CacheEnv::new("extraction-cache-no-hash");
        let source_id = env.import();
        env.db
            .with_connection(|connection| -> Result<(), DbError> {
                connection.execute(
                    "UPDATE sources SET content_hash = NULL WHERE id = ?1",
                    [&source_id],
                )?;
                Ok(())
            })
            .expect("the source should be updated");

        let read =
            read_into(&env.db, &env.store, &source_id, VERSION).expect("the read should succeed");
        assert_eq!(
            read,
            ExtractionCacheRead::Miss {
                reason: MissReason::NoHash
            }
        );

        let write = write_into(
            &env.db,
            &env.store,
            &source_id,
            VERSION,
            text_payload(),
            layout_payload(),
        )
        .expect_err("a source without a hash cannot be cached");
        assert_eq!(write.code, ErrorCode::Validation);
    }

    #[test]
    fn rejects_source_ids_and_versions_before_touching_disk() {
        let env = CacheEnv::new("extraction-cache-invalid");
        let source_id = env.import();

        for id in ["", "..", "../escape", "..\\escape", "a/b", "/etc/passwd"] {
            let error = read_into(&env.db, &env.store, id, VERSION)
                .expect_err("an invalid id must be rejected");

            assert_eq!(error.code, ErrorCode::Validation, "accepted {id}");
            assert_eq!(error.details, Some(json!({ "field": "sourceId" })));
        }

        for version in [
            "",
            "has space",
            "quote\"d",
            "back\\slash",
            "control\nnewline",
            "unicode-é",
        ] {
            let error = read_into(&env.db, &env.store, &source_id, version)
                .expect_err("an invalid version must be rejected");

            assert_eq!(error.code, ErrorCode::Validation, "accepted {version:?}");
            assert_eq!(error.details, Some(json!({ "field": "extractorVersion" })));
        }

        assert!(
            !env.temp
                .join(&format!("sources/{source_id}/text.json"))
                .exists(),
            "validation must run before any cache file exists"
        );
    }

    #[test]
    fn the_read_result_serialises_the_tagged_union_the_renderer_expects() {
        let hit = serde_json::to_value(ExtractionCacheRead::Hit {
            extract_hash: "abc".to_string(),
            text: text_payload(),
            layout: layout_payload(),
        })
        .expect("the hit should serialise");
        assert_eq!(hit["state"], "hit");
        assert_eq!(hit["extractHash"], "abc");
        assert_eq!(hit["text"], text_payload());
        assert!(hit.get("reason").is_none());

        for (reason, wire) in [
            (MissReason::NotFound, "not-found"),
            (MissReason::Version, "version"),
            (MissReason::Hash, "hash"),
            (MissReason::Malformed, "malformed"),
            (MissReason::TooLarge, "too-large"),
            (MissReason::NoHash, "no-hash"),
        ] {
            let miss = serde_json::to_value(ExtractionCacheRead::Miss { reason })
                .expect("the miss should serialise");
            assert_eq!(miss["state"], "miss");
            assert_eq!(miss["reason"], wire);
        }
    }

    #[test]
    fn rejects_a_payload_that_is_not_an_object() {
        let env = CacheEnv::new("extraction-cache-payload");
        let source_id = env.import();

        let error = write_into(
            &env.db,
            &env.store,
            &source_id,
            VERSION,
            json!(["not", "an", "object"]),
            layout_payload(),
        )
        .expect_err("a non-object payload must be rejected");

        assert_eq!(error.code, ErrorCode::Validation);
    }
}
