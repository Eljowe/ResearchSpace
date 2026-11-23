/**
 * Page-level OCR extraction (M8-03).
 *
 * The pipeline renders one thin page, recognises it, assembles page-local text
 * and items, and merges the result into the existing extraction. Everything is
 * page-level: a digital page's text is never overwritten, only its offsets are
 * shifted when an earlier page's length changes.
 *
 * Cancellation is all-or-nothing. `recognisePages` checks the signal between
 * pages and immediately after each render; a cancellation throws, so
 * `extractWithOcr` never reaches the merge and the caller keeps the untouched
 * base extraction. The extraction cache is the caller's concern: this module
 * only returns a valid `ExtractionResult`.
 *
 * The OCR threshold is the caller's: `pickThinPages` takes the existing
 * `MIN_CHARS_PER_PAGE` as a parameter rather than defining a second copy in
 * `lib`.
 */

import { assembleOcrPage } from '../../lib/ocr/assemble';
import { scaleForDpi } from '../../lib/ocr/coords';
import {
  mergeOcrPages,
  ocrExtractorVersion,
  type OcrExtractionLike,
  type RecognisedPage,
} from '../../lib/ocr/merge';
import type { OcrPageResult } from '../../lib/ocr/types';
import type { PdfJsHandle } from '../pdf/extract';
import { extractionResultSchema, type ExtractionResult } from '../pdf/schema';
import type { OcrEngine } from './engine';
import { OcrError } from './errors';
import {
  createPdfRasteriser,
  DEFAULT_OCR_DPI,
  type PageRasteriser,
  type RasteriserFactory,
} from './raster';

/** Which side of the pipeline a page is on. */
export type OcrPagePhase = 'render' | 'recognize';

export interface OcrPageProgress {
  /** 1-based PDF page number. */
  readonly page: number;
  /** 1-based position in the requested page list. */
  readonly index: number;
  readonly total: number;
  readonly phase: OcrPagePhase;
}

export interface RecognisePagesOptions {
  readonly bytes: Uint8Array;
  readonly pdfjs: PdfJsHandle;
  readonly engine: OcrEngine;
  /** Page numbers to recognise, in the order to process them. */
  readonly pages: readonly number[];
  /** Raster DPI; defaults to `DEFAULT_OCR_DPI` (300). */
  readonly dpi?: number;
  readonly onProgress?: (progress: OcrPageProgress) => void;
  readonly signal?: AbortSignal;
  /** Test seam; production uses the canvas rasteriser. */
  readonly createRasteriser?: RasteriserFactory;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new OcrError('E_OCR_ABORTED', 'OCR was aborted');
}

function validatePages(pages: readonly number[]): number[] {
  const seen = new Set<number>();
  const ordered: number[] = [];
  for (const page of pages) {
    if (!Number.isInteger(page) || page < 1) {
      throw new OcrError('E_OCR_INVALID', `page number ${page} is not a positive integer`);
    }
    if (seen.has(page)) {
      throw new OcrError('E_OCR_INVALID', `page ${page} is listed twice`);
    }
    seen.add(page);
    ordered.push(page);
  }
  return ordered;
}

/** Keep control-flow codes (abort, dispose) intact; add the page to everything else. */
function pageFailure(page: number, error: unknown): OcrError {
  if (error instanceof OcrError) {
    if (error.code === 'E_OCR_ABORTED' || error.code === 'E_OCR_DISPOSED') return error;
    return new OcrError(error.code, `page ${page}: ${error.message}`, { cause: error });
  }
  return new OcrError('E_OCR_RECOGNIZE', `page ${page}: OCR failed: ${messageOf(error)}`, {
    cause: error,
  });
}

async function disposeQuietly(rasteriser: PageRasteriser): Promise<void> {
  try {
    await rasteriser.dispose();
  } catch {
    // The document is best effort to release; a recognition error wins.
  }
}

/**
 * Render and recognise the requested pages, one at a time, and return the
 * results keyed by page number. Throws on abort or failure; a partial run
 * produces no result and leaves nothing applied.
 */
export async function recognisePages(
  options: RecognisePagesOptions,
): Promise<Map<number, OcrPageResult>> {
  const pages = validatePages(options.pages);
  const results = new Map<number, OcrPageResult>();
  if (pages.length === 0) return results;

  if (!(options.bytes instanceof Uint8Array) || options.bytes.byteLength === 0) {
    throw new OcrError('E_OCR_INVALID', 'recognisePages expects non-empty PDF bytes');
  }
  throwIfAborted(options.signal);

  const dpi = options.dpi ?? DEFAULT_OCR_DPI;
  const total = pages.length;
  const factory = options.createRasteriser ?? createPdfRasteriser;
  const rasteriser = await factory({ bytes: options.bytes, pdfjs: options.pdfjs });

  try {
    for (let index = 0; index < total; index += 1) {
      const page = pages[index];
      if (page === undefined) continue;

      throwIfAborted(options.signal);
      options.onProgress?.({ page, index: index + 1, total, phase: 'render' });

      const bitmap = await rasteriser.render(page, { dpi, signal: options.signal });
      throwIfAborted(options.signal);

      options.onProgress?.({ page, index: index + 1, total, phase: 'recognize' });

      let result: OcrPageResult;
      try {
        result = await options.engine.recognizePage(bitmap, options.signal);
      } catch (error) {
        throw pageFailure(page, error);
      }
      throwIfAborted(options.signal);
      results.set(page, result);
    }
  } finally {
    await disposeQuietly(rasteriser);
  }

  return results;
}

/**
 * Page numbers whose extracted text is under `threshold` characters. Uses the
 * page range's own length, the same count the density check sees; strict `<`
 * means a page of exactly the threshold is kept as digital.
 */
export function pickThinPages(extraction: ExtractionResult, threshold: number): number[] {
  if (!Number.isFinite(threshold) || threshold < 0) {
    throw new RangeError(`threshold must be a non-negative number, got ${threshold}`);
  }
  const thin: number[] = [];
  for (const range of extraction.pages) {
    if (range.charEnd - range.charStart < threshold) thin.push(range.page);
  }
  return thin;
}

export interface ExtractWithOcrOptions {
  /** The source the caller is extracting; used for its cache key, not here. */
  readonly sourceId: string;
  readonly bytes: Uint8Array;
  readonly pdfjs: PdfJsHandle;
  readonly engine: OcrEngine;
  readonly base: ExtractionResult;
  /** Pages under this character count are recognised; pass `MIN_CHARS_PER_PAGE`. */
  readonly threshold: number;
  readonly dpi?: number;
  readonly onProgress?: (progress: OcrPageProgress) => void;
  readonly signal?: AbortSignal;
  readonly createRasteriser?: RasteriserFactory;
}

/**
 * Recognise every thin page of `base` and return the merged extraction. Does
 * not write the cache. A document with no thin page is returned unchanged.
 */
export async function extractWithOcr(options: ExtractWithOcrOptions): Promise<ExtractionResult> {
  const thin = pickThinPages(options.base, options.threshold);
  if (thin.length === 0) return options.base;

  const results = await recognisePages({
    bytes: options.bytes,
    pdfjs: options.pdfjs,
    engine: options.engine,
    pages: thin,
    ...(options.dpi === undefined ? {} : { dpi: options.dpi }),
    ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.createRasteriser === undefined
      ? {}
      : { createRasteriser: options.createRasteriser }),
  });

  const pixelsPerPoint = scaleForDpi(options.dpi ?? DEFAULT_OCR_DPI);
  const pageLayouts = new Map(options.base.layout.pages.map((page) => [page.page, page] as const));

  const recognised: RecognisedPage[] = [];
  for (const pageNumber of thin) {
    const result = results.get(pageNumber);
    if (result === undefined) continue;
    const layout = pageLayouts.get(pageNumber);
    if (layout === undefined) {
      throw new OcrError('E_OCR_RECOGNIZE', `page ${pageNumber} has no page box to place its text`);
    }
    const assembled = assembleOcrPage({
      page: pageNumber,
      pageSize: { width: layout.width, height: layout.height },
      result,
      pixelsPerPoint,
    });
    recognised.push({ page: pageNumber, text: assembled.text, items: assembled.items });
  }

  const merged: OcrExtractionLike = mergeOcrPages(options.base, recognised, {
    extractorVersion: ocrExtractorVersion(options.base.extractorVersion),
  });
  return extractionResultSchema.parse(merged);
}
