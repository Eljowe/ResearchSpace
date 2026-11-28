//! The extraction cache: `text.json` and `layout.json` under `sources/<id>/`.
//!
//! One source's effective extraction — today pdf.js text, later a per-page merge
//! of pdf.js and OCR text — is stored beside its PDF so opening a paper never
//! re-runs extraction. Both files are JSON objects with three keys, and the
//! renderer's zod schemas own the payload:
//!
//! ```text
//! { "extractHash": "<hex>", "extractorVersion": "<id>@<n>", "payload": { ... } }
//! ```
//!
//! The cache key lives in Rust only: `sha256(extractorVersion + "\0" + content_hash)`
//! where `content_hash` is `sources.content_hash`, the original PDF's SHA-256.
//! The renderer supplies the extractor version and gets the hash back; it never
//! computes one.
//!
//! A lookup is a hit only when both files exist, both parse, both carry the same
//! `extractHash`, that hash equals the expected one, and the envelope's
//! `extractorVersion` matches. Anything else is a whole miss: there is no partial
//! hit. Writes put `layout.json` first and `text.json` last, so `text.json` is the
//! commit marker for an entry; a crash between the two leaves a miss (the halves'
//! hashes differ), and each file is replaced atomically by `store::atomic`.
//!
//! Caps are enforced on the serialised envelope, not on payload fields, so Rust
//! stays ignorant of the payload shape. `text.json` holds the document text and
//! one range record per page; `layout.json` holds a box per text item. A dense
//! 2,000-page paper is roughly a few megabytes of text and tens of thousands of
//! items, so 16 MiB and 64 MiB leave an order of magnitude of headroom without
//! letting a runaway extraction fill the disk.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;

use super::paths;
use super::{Store, StoreError};
use crate::ingest::hash::hash_bytes;

/// File name of the text half of the cache.
pub const TEXT_FILE: &str = "text.json";

/// File name of the layout half of the cache.
pub const LAYOUT_FILE: &str = "layout.json";

/// Largest accepted `text.json` envelope: 16 MiB.
pub const TEXT_FILE_MAX_BYTES: usize = 16 * 1024 * 1024;

/// Largest accepted `layout.json` envelope: 64 MiB.
pub const LAYOUT_FILE_MAX_BYTES: usize = 64 * 1024 * 1024;

/// The documented caps, bundled so a test can inject smaller ones.
#[derive(Debug, Clone, Copy)]
pub struct Caps {
    pub text: usize,
    pub layout: usize,
}

/// Caps used by every real command.
pub const DOCUMENTED_CAPS: Caps = Caps {
    text: TEXT_FILE_MAX_BYTES,
    layout: LAYOUT_FILE_MAX_BYTES,
};

/// Separator between the two key parts. A NUL cannot occur in either input.
const HASH_SEPARATOR: u8 = 0;

/// Why a lookup did not return the stored extraction. Serialised as
/// `not-found`, `version`, `hash`, `malformed`, or `too-large`; the command adds
/// `no-hash` for a source with no `content_hash`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CacheMissReason {
    NotFound,
    Version,
    Hash,
    Malformed,
    TooLarge,
}

/// A stored extraction, already parsed into the two opaque payloads.
#[derive(Debug, Clone, PartialEq)]
pub struct CacheEntry {
    /// The cache key both files carry.
    pub extract_hash: String,
    /// The `payload` of `text.json`.
    pub text: Value,
    /// The `payload` of `layout.json`.
    pub layout: Value,
}

impl CacheEntry {
    /// Whether this entry is the one `extractor_version` and `content_hash` name.
    pub fn is_hit(&self, extractor_version: &str, content_hash: &str) -> bool {
        self.extract_hash == extract_hash(extractor_version, content_hash)
    }
}

/// Outcome of reading the cache: the entry, or the reason it is unusable.
#[derive(Debug, Clone, PartialEq)]
pub enum CacheLookup {
    Hit(Box<CacheEntry>),
    Miss(CacheMissReason),
}

/// Failures the cache cannot express as a miss: a bad id and real I/O trouble.
#[derive(Debug, Error)]
pub enum ExtractionCacheError {
    #[error("{0}")]
    Invalid(String),
    #[error("the {file} payload is {bytes} bytes; the cap is {max}")]
    TooLarge {
        file: &'static str,
        bytes: usize,
        max: usize,
    },
    #[error(transparent)]
    Io(#[from] std::io::Error),
}

/// The on-disk envelope. `payload` is opaque to Rust.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CacheEnvelope {
    extract_hash: String,
    extractor_version: String,
    payload: Value,
}

/// `sha256(extractor_version + "\0" + content_hash)`, lowercase hexadecimal.
///
/// This is the only place the cache key is computed.
pub fn extract_hash(extractor_version: &str, content_hash: &str) -> String {
    let mut key = Vec::with_capacity(extractor_version.len() + 1 + content_hash.len());
    key.extend_from_slice(extractor_version.as_bytes());
    key.push(HASH_SEPARATOR);
    key.extend_from_slice(content_hash.as_bytes());
    hash_bytes(&key)
}

/// Reads one source's cached extraction.
///
/// `content_hash` is `sources.content_hash`; the caller refuses a source with no
/// hash before this point.
pub fn read(
    store: &Store,
    source_id: &str,
    extractor_version: &str,
    content_hash: &str,
) -> Result<CacheLookup, ExtractionCacheError> {
    read_with_caps(
        store,
        source_id,
        extractor_version,
        content_hash,
        DOCUMENTED_CAPS,
    )
}

/// Writes both halves of one source's extraction and returns the cache key.
///
/// `layout.json` is written first and `text.json` last, so `text.json` is the
/// commit marker: an interrupted write never becomes a hit.
pub fn write(
    store: &Store,
    source_id: &str,
    extractor_version: &str,
    content_hash: &str,
    text: &Value,
    layout: &Value,
) -> Result<String, ExtractionCacheError> {
    write_with_caps(
        store,
        source_id,
        extractor_version,
        content_hash,
        text,
        layout,
        DOCUMENTED_CAPS,
    )
}

fn read_with_caps(
    store: &Store,
    source_id: &str,
    extractor_version: &str,
    content_hash: &str,
    caps: Caps,
) -> Result<CacheLookup, ExtractionCacheError> {
    let text_bytes = match read_capped(store, source_id, TEXT_FILE, caps.text) {
        Ok(Some(bytes)) => bytes,
        Ok(None) => return Ok(CacheLookup::Miss(CacheMissReason::NotFound)),
        // A file over its cap is a cache we refuse, not a failed request.
        Err(ExtractionCacheError::TooLarge { .. }) => {
            return Ok(CacheLookup::Miss(CacheMissReason::TooLarge));
        }
        Err(error) => return Err(error),
    };
    let layout_bytes = match read_capped(store, source_id, LAYOUT_FILE, caps.layout) {
        Ok(Some(bytes)) => bytes,
        Ok(None) => return Ok(CacheLookup::Miss(CacheMissReason::NotFound)),
        Err(ExtractionCacheError::TooLarge { .. }) => {
            return Ok(CacheLookup::Miss(CacheMissReason::TooLarge));
        }
        Err(error) => return Err(error),
    };

    let Some(text) = parse_envelope(&text_bytes) else {
        return Ok(CacheLookup::Miss(CacheMissReason::Malformed));
    };
    let Some(layout) = parse_envelope(&layout_bytes) else {
        return Ok(CacheLookup::Miss(CacheMissReason::Malformed));
    };

    if text.extractor_version != extractor_version {
        return Ok(CacheLookup::Miss(CacheMissReason::Version));
    }
    if text.extract_hash != layout.extract_hash {
        // One half is from a different extraction; neither can be trusted.
        return Ok(CacheLookup::Miss(CacheMissReason::Hash));
    }

    let entry = CacheEntry {
        extract_hash: text.extract_hash,
        text: text.payload,
        layout: layout.payload,
    };
    if !entry.is_hit(extractor_version, content_hash) {
        return Ok(CacheLookup::Miss(CacheMissReason::Hash));
    }

    Ok(CacheLookup::Hit(Box::new(entry)))
}

fn write_with_caps(
    store: &Store,
    source_id: &str,
    extractor_version: &str,
    content_hash: &str,
    text: &Value,
    layout: &Value,
    caps: Caps,
) -> Result<String, ExtractionCacheError> {
    let hash = extract_hash(extractor_version, content_hash);
    let text_bytes = serialise(extractor_version, &hash, text, TEXT_FILE, caps.text)?;
    let layout_bytes = serialise(extractor_version, &hash, layout, LAYOUT_FILE, caps.layout)?;

    // Layout first, text last: `text.json` is the commit marker.
    store.write(source_id, LAYOUT_FILE, &layout_bytes)?;
    store.write(source_id, TEXT_FILE, &text_bytes)?;

    Ok(hash)
}

fn serialise(
    extractor_version: &str,
    hash: &str,
    payload: &Value,
    file: &'static str,
    cap: usize,
) -> Result<Vec<u8>, ExtractionCacheError> {
    let envelope = CacheEnvelope {
        extract_hash: hash.to_string(),
        extractor_version: extractor_version.to_string(),
        payload: payload.clone(),
    };
    let bytes = serde_json::to_vec(&envelope).map_err(|error| {
        ExtractionCacheError::Invalid(format!("the {file} payload is not valid JSON: {error}"))
    })?;
    if bytes.len() > cap {
        return Err(ExtractionCacheError::TooLarge {
            file,
            bytes: bytes.len(),
            max: cap,
        });
    }
    Ok(bytes)
}

/// Reads one cache file unless it is missing or over `cap`.
fn read_capped(
    store: &Store,
    source_id: &str,
    relative: &'static str,
    cap: usize,
) -> Result<Option<Vec<u8>>, ExtractionCacheError> {
    let path = paths::source_file(store.root(), source_id, relative)?;
    let metadata = match std::fs::metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(ExtractionCacheError::Io(error)),
    };
    let length = usize::try_from(metadata.len()).unwrap_or(usize::MAX);
    if length > cap {
        return Err(ExtractionCacheError::TooLarge {
            file: relative,
            bytes: length,
            max: cap,
        });
    }
    Ok(Some(store.read(source_id, relative)?))
}

fn parse_envelope(bytes: &[u8]) -> Option<CacheEnvelope> {
    serde_json::from_slice(bytes).ok()
}

impl From<StoreError> for ExtractionCacheError {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Invalid(message) => Self::Invalid(message),
            StoreError::NotFound(message) => {
                Self::Io(std::io::Error::new(std::io::ErrorKind::NotFound, message))
            }
            StoreError::Exists(message) => Self::Io(std::io::Error::new(
                std::io::ErrorKind::AlreadyExists,
                message,
            )),
            StoreError::Io(source) => Self::Io(source),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;
    use serde_json::json;

    const VERSION: &str = "pdfjs-dist@5.v1";
    const FILE_HASH: &str = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

    fn store(prefix: &str) -> (TempDir, Store) {
        let temp = TempDir::new(prefix);
        let store = Store::open(temp.path()).expect("the store should open");
        (temp, store)
    }

    fn text_payload() -> Value {
        json!({ "docText": "hello", "pages": [{ "page": 1, "charStart": 0, "charEnd": 5 }] })
    }

    fn layout_payload() -> Value {
        json!({ "pageCount": 1, "pages": [{ "page": 1, "width": 10.0, "height": 10.0 }], "items": [] })
    }

    #[test]
    fn the_cache_key_is_the_version_and_file_hash_separated_by_a_nul() {
        let expected = hash_bytes(format!("{VERSION}\0{FILE_HASH}").as_bytes());

        assert_eq!(extract_hash(VERSION, FILE_HASH), expected);
        // The separator keeps two different inputs from hashing alike.
        assert_ne!(extract_hash("ab", "c"), extract_hash("a", "bc"));
    }

    #[test]
    fn writes_both_files_and_reads_back_the_identical_payloads() {
        let (_temp, store) = store("extraction-round-trip");

        let hash = write(
            &store,
            "src-1",
            VERSION,
            FILE_HASH,
            &text_payload(),
            &layout_payload(),
        )
        .expect("the write should succeed");
        assert_eq!(hash, extract_hash(VERSION, FILE_HASH));

        let lookup = read(&store, "src-1", VERSION, FILE_HASH).expect("the read should work");
        let CacheLookup::Hit(entry) = lookup else {
            panic!("expected a hit, got {lookup:?}");
        };
        assert_eq!(entry.extract_hash, hash);
        assert_eq!(entry.text, text_payload());
        assert_eq!(entry.layout, layout_payload());
    }

    #[test]
    fn a_different_extractor_version_is_a_version_miss() {
        let (_temp, store) = store("extraction-version");
        write(
            &store,
            "src-1",
            VERSION,
            FILE_HASH,
            &text_payload(),
            &layout_payload(),
        )
        .expect("the write should succeed");

        let lookup =
            read(&store, "src-1", "pdfjs-dist@6.v1", FILE_HASH).expect("the read should work");

        assert_eq!(lookup, CacheLookup::Miss(CacheMissReason::Version));
    }

    #[test]
    fn a_different_file_hash_is_a_hash_miss() {
        let (_temp, store) = store("extraction-hash");
        write(
            &store,
            "src-1",
            VERSION,
            FILE_HASH,
            &text_payload(),
            &layout_payload(),
        )
        .expect("the write should succeed");

        let lookup =
            read(&store, "src-1", VERSION, "another-file-hash").expect("the read should work");

        assert_eq!(lookup, CacheLookup::Miss(CacheMissReason::Hash));
    }

    #[test]
    fn a_half_written_entry_is_a_miss() {
        let (_temp, store) = store("extraction-half");
        write(
            &store,
            "src-1",
            VERSION,
            FILE_HASH,
            &text_payload(),
            &layout_payload(),
        )
        .expect("the write should succeed");

        // Only one half present, as an interrupted first write leaves it.
        store
            .write("src-1", TEXT_FILE, b"{}")
            .expect("the text half should be replaceable");
        std::fs::remove_file(store.root().join("sources/src-1").join(LAYOUT_FILE))
            .expect("the layout half should be removable");

        let lookup = read(&store, "src-1", VERSION, FILE_HASH).expect("the read should work");
        assert_eq!(lookup, CacheLookup::Miss(CacheMissReason::NotFound));
    }

    #[test]
    fn the_two_halves_must_carry_the_same_hash() {
        let (_temp, store) = store("extraction-mismatch");
        write(
            &store,
            "src-1",
            VERSION,
            FILE_HASH,
            &text_payload(),
            &layout_payload(),
        )
        .expect("the write should succeed");

        // A layout from a different key next to a text half from this one.
        store
            .write(
                "src-1",
                LAYOUT_FILE,
                serde_json::to_vec(&json!({
                    "extractHash": "deadbeef",
                    "extractorVersion": VERSION,
                    "payload": layout_payload(),
                }))
                .expect("the envelope should serialise")
                .as_slice(),
            )
            .expect("the layout half should be replaceable");

        let lookup = read(&store, "src-1", VERSION, FILE_HASH).expect("the read should work");
        assert_eq!(lookup, CacheLookup::Miss(CacheMissReason::Hash));
    }

    #[test]
    fn truncated_or_unknown_fields_are_malformed() {
        let (_temp, store) = store("extraction-malformed");
        write(
            &store,
            "src-1",
            VERSION,
            FILE_HASH,
            &text_payload(),
            &layout_payload(),
        )
        .expect("the write should succeed");

        for bytes in [
            &b""[..],
            &b"{\"extractHash\":\"x\""[..],
            &b"{\"other\":1}"[..],
        ] {
            store
                .write("src-1", TEXT_FILE, bytes)
                .expect("the text half should be replaceable");
            let lookup = read(&store, "src-1", VERSION, FILE_HASH).expect("the read should work");
            assert_eq!(
                lookup,
                CacheLookup::Miss(CacheMissReason::Malformed),
                "accepted {:?}",
                String::from_utf8_lossy(bytes)
            );
            // Restore a good half for the next case.
            write(
                &store,
                "src-1",
                VERSION,
                FILE_HASH,
                &text_payload(),
                &layout_payload(),
            )
            .expect("the rewrite should succeed");
        }
    }

    #[test]
    fn a_payload_over_its_cap_is_refused_before_anything_is_written() {
        let (_temp, store) = store("extraction-oversize");

        let error = write_with_caps(
            &store,
            "src-1",
            VERSION,
            FILE_HASH,
            &text_payload(),
            &layout_payload(),
            Caps {
                text: 0,
                layout: LAYOUT_FILE_MAX_BYTES,
            },
        )
        .expect_err("an over-cap text payload must be refused");

        assert!(
            matches!(error, ExtractionCacheError::TooLarge { file, .. } if file == TEXT_FILE),
            "unexpected error: {error}"
        );
        assert!(
            matches!(
                read(&store, "src-1", VERSION, FILE_HASH).expect("the read should work"),
                CacheLookup::Miss(CacheMissReason::NotFound)
            ),
            "a refused write must leave no entry behind"
        );
    }

    #[test]
    fn an_over_cap_file_on_disk_is_a_miss() {
        let (_temp, store) = store("extraction-oversize-read");
        store
            .write("src-1", TEXT_FILE, &[b' '; 64])
            .expect("the oversized file should be writable");

        let lookup = read_with_caps(
            &store,
            "src-1",
            VERSION,
            FILE_HASH,
            Caps {
                text: 32,
                layout: 32,
            },
        )
        .expect("the read should work");

        assert_eq!(lookup, CacheLookup::Miss(CacheMissReason::TooLarge));
    }

    #[test]
    fn rejects_a_source_id_that_climbs_out_of_the_store() {
        let (temp, store) = store("extraction-traversal");

        for id in ["..", "../escape", "..\\escape", "a/b", "/etc/passwd"] {
            let error = write(
                &store,
                id,
                VERSION,
                FILE_HASH,
                &text_payload(),
                &layout_payload(),
            )
            .expect_err("an escaping id must be refused");

            assert!(
                matches!(error, ExtractionCacheError::Invalid(_)),
                "accepted {id}: {error}"
            );
        }

        assert!(!temp.path().join("escape").join("text.json").exists());
    }
}
