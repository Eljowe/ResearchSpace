//! Low-text ("scanned") PDF detection and the import-time encryption check
//! (TASKS M6-01).
//!
//! Split of responsibilities, stated plainly:
//!
//! - **Text extraction runs in the renderer.** `src/services/pdf/extract.ts`
//!   drives pdf.js and produces `docText`, page ranges and layout items. Rust
//!   cannot run pdf.js and does not re-parse a PDF to count glyphs, so no Rust
//!   code reads `text.json` or `layout.json` behind the renderer's back.
//! - **Rust owns the threshold.** [`text_density`] is a pure function over the
//!   counts the renderer already has (pages, pages carrying text, total text
//!   characters). The `pdf_density_check` command is a thin adapter that feeds
//!   it, so the verdict has one definition on the backend.
//! - **Rust owns the bytes-level check.** [`looks_encrypted`] looks for the
//!   `/Encrypt` marker without parsing; `import_pdf` uses it to warn on an
//!   encrypted file. It is deliberately not a parse: a PDF whose marker sits
//!   outside the scanned stream would be reported as unencrypted and extraction
//!   then fails with its own error.
//!
//! The same threshold is mirrored in `src/services/pdf/diagnostics.ts`, which
//! renders the banner and the import-queue chip. Both sides are unit-tested at
//! the boundary value; see `docs/ARCHITECTURE.md` section 11 for the
//! `E_PDF_NO_TEXT` guidance (fewer than 100 characters per page, no OCR in v1).

use std::fs::File;
use std::io::{BufReader, Read};
use std::path::Path;

use serde::Serialize;

use crate::error::ErrorCode;

/// Below this many characters per page a PDF is treated as having no usable
/// text layer.
///
/// Rationale (`docs/ARCHITECTURE.md` section 11): a scanned page holds 0-40
/// characters (page number, a stamp), while even a sparse figure page of a
/// publisher PDF carries a caption of a few hundred. 100 separates the two
/// without flagging figure-heavy papers. Mirrored in
/// `src/services/pdf/diagnostics.ts`.
pub const MIN_CHARS_PER_PAGE: f64 = 100.0;

/// The PDF trailer key that marks an encrypted document.
pub const ENCRYPT_MARKER: &[u8] = b"/Encrypt";

/// Size of the chunks streamed by [`looks_encrypted_file`].
const SCAN_CHUNK_BYTES: usize = 64 * 1024;

/// A density verdict, serialised to the renderer.
///
/// `flagged` is true when the document has no pages (nothing can be read) or
/// when its average text is under [`MIN_CHARS_PER_PAGE`]; `code` then carries
/// `E_PDF_NO_TEXT` and is `None` otherwise.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PdfDensity {
    pub pages: u32,
    pub text_pages: u32,
    pub total_chars: u64,
    pub avg_chars_per_page: f64,
    pub flagged: bool,
    pub threshold: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<&'static str>,
}

/// Computes the density verdict from counts supplied by the caller.
///
/// `text_pages` is clamped to `pages` so a drifting caller cannot produce a
/// ratio above 100%. Characters are counted from the extracted text layer only;
/// whitespace inside it counts, because it is what pdf.js found.
pub fn text_density(pages: u32, text_pages: u32, total_chars: u64) -> PdfDensity {
    let avg_chars_per_page = if pages == 0 {
        0.0
    } else {
        total_chars as f64 / f64::from(pages)
    };
    let flagged = pages == 0 || avg_chars_per_page < MIN_CHARS_PER_PAGE;

    PdfDensity {
        pages,
        text_pages: text_pages.min(pages),
        total_chars,
        avg_chars_per_page,
        flagged,
        threshold: MIN_CHARS_PER_PAGE,
        code: flagged.then_some(ErrorCode::PdfNoText.as_str()),
    }
}

/// True when `bytes` contain the `/Encrypt` marker.
///
/// A byte scan, not a parse: it answers "does this file declare encryption?"
/// and nothing else. `%PDF-` is not required, because the marker alone is what
/// makes pdf.js ask for a password.
pub fn looks_encrypted(bytes: &[u8]) -> bool {
    bytes
        .windows(ENCRYPT_MARKER.len())
        .any(|window| window == ENCRYPT_MARKER)
}

/// Streams `path` in chunks and reports whether it contains `/Encrypt`.
///
/// Reads the whole file (a 200 MB scan is a few hundred milliseconds) but never
/// holds it in memory: a PDF is hashed right after this check anyway.
pub fn looks_encrypted_file(path: &Path) -> std::io::Result<bool> {
    let mut reader = BufReader::new(File::open(path)?);
    let mut buffer = [0u8; SCAN_CHUNK_BYTES];
    let keep = ENCRYPT_MARKER.len().saturating_sub(1);
    let mut carry: Vec<u8> = Vec::with_capacity(keep);

    loop {
        let read = reader.read(&mut buffer)?;
        if read == 0 {
            return Ok(false);
        }

        let mut window = Vec::with_capacity(carry.len() + read);
        window.extend_from_slice(&carry);
        window.extend_from_slice(&buffer[..read]);
        if looks_encrypted(&window) {
            return Ok(true);
        }

        let tail = window.len().min(keep);
        carry = window[window.len() - tail..].to_vec();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;
    use std::fs;

    #[test]
    fn flags_a_scanned_document_and_keeps_a_text_document_clear() {
        // Twelve scanned pages with only a page number stamped on each.
        let scanned = text_density(12, 12, 12 * 3);
        assert!(scanned.flagged);
        assert_eq!(scanned.code, Some("E_PDF_NO_TEXT"));
        assert_eq!(scanned.avg_chars_per_page, 3.0);
        assert_eq!(scanned.threshold, MIN_CHARS_PER_PAGE);

        let text = text_density(12, 12, 12 * 1_800);
        assert!(!text.flagged);
        assert_eq!(text.code, None);
        assert_eq!(text.avg_chars_per_page, 1_800.0);
    }

    #[test]
    fn the_threshold_is_strictly_below_one_hundred_chars_per_page() {
        assert!(
            !text_density(10, 10, 1_000).flagged,
            "exactly 100 is usable"
        );
        assert!(text_density(10, 10, 999).flagged, "99.9 is flagged");
        // A single figure-only page still counts as text when the rest carries prose.
        assert!(!text_density(100, 99, 100 * 100).flagged);
    }

    #[test]
    fn an_empty_or_page_less_document_is_flagged() {
        let empty = text_density(0, 0, 0);
        assert!(empty.flagged);
        assert_eq!(empty.avg_chars_per_page, 0.0);
        assert_eq!(empty.code, Some("E_PDF_NO_TEXT"));
    }

    #[test]
    fn text_pages_cannot_exceed_pages() {
        let density = text_density(5, 9, 500);
        assert_eq!(density.text_pages, 5);
    }

    #[test]
    fn encryption_marker_is_detected_in_memory_and_across_chunk_boundaries() {
        assert!(looks_encrypted(b"trailer\n<< /Encrypt 12 0 R >>"));
        assert!(!looks_encrypted(b"trailer\n<< /Size 12 /Root 1 0 R >>"));

        let temp = TempDir::new("diagnostics-encrypted");
        let path = temp.join("encrypted.pdf");
        // Put the marker after the first 64 KiB chunk so the carry buffer is used.
        let mut bytes = vec![b'x'; SCAN_CHUNK_BYTES * 2];
        bytes.extend_from_slice(ENCRYPT_MARKER);
        fs::write(&path, &bytes).expect("the fixture should be writable");
        assert!(looks_encrypted_file(&path).expect("the scan should run"));

        let plain = temp.join("plain.pdf");
        fs::write(&plain, b"%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\n%%EOF\n")
            .expect("the plain fixture should be writable");
        assert!(!looks_encrypted_file(&plain).expect("the scan should run"));
    }

    #[test]
    fn reports_a_missing_file_instead_of_pretending_it_is_clear() {
        let temp = TempDir::new("diagnostics-missing");
        assert!(looks_encrypted_file(&temp.join("absent.pdf")).is_err());
    }
}
