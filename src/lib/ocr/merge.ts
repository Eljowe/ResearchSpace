/**
 * Merge recognised pages into the app's `ExtractionResult` shape (M8-03).
 *
 * The merged value is structurally the extraction result (`src/services/pdf/
 * schema.ts`): `docText`, `pages[]` ranges, `layout.items` and warnings. `lib`
 * must not import `services`, so the shape is declared here as
 * `OcrExtractionLike`; the service layer parses the returned value with
 * `extractionResultSchema` before handing it on, which keeps the offset
 * invariants honest.
 *
 * Page text is rebuilt page by page with the extractor's exact join rule
 * (`src/services/pdf/extract.ts` lines 289-291 and 313): a newline separates
 * pages, and a digital page's slice of `docText` is carried over unchanged. A
 * recognised page substitutes only its own slice; digital pages and their items
 * are never rewritten, only shifted by the page's delta.
 *
 * The item list is rebuilt in page order, which keeps `charStart` sorted (the
 * resolver's binary search depends on it) and every `charEnd` inside the new
 * `docText`.
 *
 * Pure and synchronous.
 */

import type { LayoutItem, PageLayout } from '../anchor/types';

/** One page's range in `docText`; `origin` is `text` for pdf.js, `ocr` otherwise. */
export interface MergePageRange {
  page: number;
  charStart: number;
  charEnd: number;
  origin?: 'text' | 'ocr';
}

/**
 * The structural extraction result this module reads and writes. It matches
 * `ExtractionResult` in `src/services/pdf/schema.ts`; the service parses the
 * output with that schema.
 */
export interface OcrExtractionLike {
  extractorVersion: string;
  docText: string;
  pages: MergePageRange[];
  layout: {
    pageCount: number;
    pages: PageLayout[];
    items: LayoutItem[];
  };
  warnings: string[];
}

/** One assembled page ready to substitute into the base extraction. */
export interface RecognisedPage {
  readonly page: number;
  /** Page-local text from `assembleOcrPage`. */
  readonly text: string;
  /** Page-local `LayoutItem`s from `assembleOcrPage`. */
  readonly items: readonly LayoutItem[];
}

export interface MergeOcrOptions {
  /**
   * Composed by the caller with `ocrExtractorVersion`; a different string
   * invalidates the extraction cache entry.
   */
  readonly extractorVersion: string;
}

/** Current OCR ordering/assembly/merge pipeline. Bump on any behaviour change. */
export const OCR_PIPELINE_VERSION = 'v1';

/** The engine id used in the composed extractor version. */
export const OCR_ENGINE_ID = 'tesseract';

/**
 * Compose the extractor version stored with an OCR'd extraction:
 * `<base>+ocr:<engine>/<pipeline-version>`, for example
 * `pdfjs-dist@6.v1+ocr:tesseract/v1`.
 */
export function ocrExtractorVersion(baseVersion: string, engineId = OCR_ENGINE_ID): string {
  if (baseVersion.length === 0) {
    throw new RangeError('base extractor version must not be empty');
  }
  if (engineId.length === 0) throw new RangeError('OCR engine id must not be empty');
  return `${baseVersion}+ocr:${engineId}/${OCR_PIPELINE_VERSION}`;
}

function validateRecognisedPage(page: RecognisedPage, pageCount: number): void {
  if (!Number.isInteger(page.page) || page.page < 1 || page.page > pageCount) {
    throw new RangeError(`recognised page ${page.page} is outside 1..${pageCount}`);
  }

  let previousEnd = 0;
  for (const item of page.items) {
    if (item.page !== page.page) {
      throw new RangeError(`recognised page ${page.page}: item declares page ${item.page}`);
    }
    if (item.charStart < previousEnd) {
      throw new RangeError(
        `recognised page ${page.page}: items are out of order or overlap at ${item.charStart}`,
      );
    }
    if (item.charEnd < item.charStart || item.charEnd > page.text.length) {
      throw new RangeError(
        `recognised page ${page.page}: item range ${item.charStart}..${item.charEnd} ` +
          `is not inside the page text (${page.text.length} code units)`,
      );
    }
    previousEnd = item.charEnd;
  }
}

function groupItemsByPage(items: readonly LayoutItem[]): Map<number, LayoutItem[]> {
  const byPage = new Map<number, LayoutItem[]>();
  for (const item of items) {
    const list = byPage.get(item.page);
    if (list === undefined) byPage.set(item.page, [item]);
    else list.push(item);
  }
  return byPage;
}

/**
 * Substitute recognised pages into `base` and return a new extraction result.
 * An empty `recognised` list returns `base` itself: there is nothing to merge.
 */
export function mergeOcrPages(
  base: OcrExtractionLike,
  recognised: readonly RecognisedPage[],
  opts: MergeOcrOptions,
): OcrExtractionLike {
  if (recognised.length === 0) return base;
  if (opts.extractorVersion.length === 0) {
    throw new RangeError('extractorVersion must not be empty');
  }

  const pageCount = base.layout.pageCount;
  if (base.pages.length !== pageCount) {
    throw new RangeError(
      `base extraction has ${base.pages.length} page ranges for ${pageCount} pages`,
    );
  }

  const byPage = new Map<number, RecognisedPage>();
  for (const page of recognised) {
    if (byPage.has(page.page)) {
      throw new RangeError(`page ${page.page} is recognised twice`);
    }
    validateRecognisedPage(page, pageCount);
    byPage.set(page.page, page);
  }

  const baseItems = groupItemsByPage(base.layout.items);
  const pages: MergePageRange[] = [];
  const items: LayoutItem[] = [];
  let docText = '';

  for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
    const source = base.pages[pageNumber - 1];
    if (source === undefined) {
      throw new RangeError(`base extraction is missing page ${pageNumber}`);
    }
    if (source.page !== pageNumber) {
      throw new RangeError(`base page range ${pageNumber} declares page ${source.page}`);
    }

    const pageStart = docText.length;
    const ocr = byPage.get(pageNumber);

    if (ocr !== undefined) {
      docText += ocr.text;
      for (const item of ocr.items) {
        items.push({
          ...item,
          page: pageNumber,
          charStart: item.charStart + pageStart,
          charEnd: item.charEnd + pageStart,
        });
      }
      pages.push({
        page: pageNumber,
        charStart: pageStart,
        charEnd: docText.length,
        origin: 'ocr',
      });
    } else {
      docText += base.docText.slice(source.charStart, source.charEnd);
      const delta = pageStart - source.charStart;
      for (const item of baseItems.get(pageNumber) ?? []) {
        items.push({
          ...item,
          charStart: item.charStart + delta,
          charEnd: item.charEnd + delta,
        });
      }
      pages.push({
        page: pageNumber,
        charStart: pageStart,
        charEnd: docText.length,
        origin: 'text',
      });
    }

    if (pageNumber < pageCount) docText += '\n';
  }

  const count = byPage.size;
  return {
    extractorVersion: opts.extractorVersion,
    docText,
    pages,
    layout: {
      pageCount,
      pages: base.layout.pages,
      items,
    },
    warnings: [...base.warnings, `ocr: ${count} page${count === 1 ? '' : 's'} recognised`],
  };
}
