/**
 * Page-count limits for one PDF (TASKS M6-12, ARCHITECTURE section 13).
 *
 * Pure and synchronous: no pdf.js, no I/O. `src/services/pdf/extract.ts` uses
 * the verdict to refuse an oversized document after `getDocument` resolves and
 * before the page loop starts, so a 2,000-page file costs one parse, not
 * minutes of text extraction.
 *
 * The thresholds are the ones in ARCHITECTURE section 13: a document of 1,000
 * pages still extracts; 801-1,000 is accepted with a warning; above 1,000 is
 * refused because the app promises 1,000 pages under 90 s.
 */

/** Largest page count the app extracts. Above this the document is refused. */
export const MAX_PDF_PAGES = 1_000;

/** Above this page count extraction is accepted with a warning. */
export const PDF_PAGE_WARNING_THRESHOLD = 800;

/** What a page count means for extraction. */
export type PdfPageCountVerdict =
  | { readonly status: 'accept' }
  | { readonly status: 'warn'; readonly pageCount: number; readonly threshold: number }
  | { readonly status: 'refuse'; readonly pageCount: number; readonly limit: number };

/**
 * Classify a document's page count.
 *
 * Boundaries: at or below 800 accepts silently, 801-1,000 warns, and above
 * 1,000 refuses. A zero/negative count (an empty document, which pdf.js
 * rejects earlier) is accepted here; it is not this classifier's concern.
 */
export function pdfPageCountVerdict(pageCount: number): PdfPageCountVerdict {
  if (pageCount > MAX_PDF_PAGES) {
    return { status: 'refuse', pageCount, limit: MAX_PDF_PAGES };
  }
  if (pageCount > PDF_PAGE_WARNING_THRESHOLD) {
    return { status: 'warn', pageCount, threshold: PDF_PAGE_WARNING_THRESHOLD };
  }
  return { status: 'accept' };
}
