/**
 * The extractor seam (TASKS M8-02).
 *
 * `extractPaper` is the pdf.js implementation; later tasks add an OCR pass
 * behind the same interface without changing the import queue or the reader.
 * `version` is part of the extraction cache key (`EXTRACTOR_VERSION`), so a new
 * extractor writes a new entry instead of reusing another one's cache.
 */

import type { ExtractionResult } from './schema';
import { EXTRACTOR_VERSION } from './schema';
import { extractPaper, type ExtractOptions } from './extract';

/** One way of turning a PDF's bytes into `docText` and a text-layer layout. */
export interface PdfExtractor {
  /** Stable implementation id, e.g. `pdfjs`. */
  readonly id: string;
  /**
   * `id@revision`, stamped into every extraction and into the cache key. Bump it
   * whenever geometry, text assembly, or ordering changes.
   */
  readonly version: string;
  extract(bytes: Uint8Array, opts?: ExtractOptions): Promise<ExtractionResult>;
}

/** The pdf.js text extractor; the only implementation today. */
export function createPdfJsExtractor(): PdfExtractor {
  return {
    id: 'pdfjs',
    version: EXTRACTOR_VERSION,
    extract: (bytes, opts) => extractPaper(bytes, opts),
  };
}
