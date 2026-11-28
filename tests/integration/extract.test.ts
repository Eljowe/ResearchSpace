/**
 * Extraction against the real eval corpus (TASKS M0-06).
 *
 * Three producers, chosen for how differently they mark up their text layer:
 * E01 arXiv (two-column, separate text run per line), E05 PLOS (single-column,
 * justified prose) and E13 eLife (tagged PDF with margin line numbers and
 * figure-only pages). Everything runs offline against the committed corpus in
 * `tests/fixtures/pdfs/`; run `npm run fixtures:fetch` first.
 *
 * The last test is the point of the task: a verbatim sentence from a publisher
 * PDF must resolve to rectangles on the right page through the real anchor
 * pipeline, not just to a string offset.
 */

import { describe, expect, it } from 'vitest';
import { buildDocIndex } from '../../src/lib/anchor/docIndex';
import { resolveQuote } from '../../src/lib/anchor/resolve';
import type { LayoutItem } from '../../src/lib/anchor/types';
import { countPdfPages, extractPaper, type PdfJsHandle } from '../../src/services/pdf/extract';
import { EXTRACTOR_VERSION, type ExtractionResult } from '../../src/services/pdf/schema';

/**
 * The app has no `@types/node` (tsconfig loads only `vite/client`), so the one
 * Node built-in this file needs is imported through a non-literal specifier and
 * typed here. Tests run in Node; nothing else in `src/` or `tests/` reads disk.
 */
const nodeFsModule = 'node:fs/promises';
const { readFile } = (await import(/* @vite-ignore */ nodeFsModule)) as {
  readFile: (path: string) => Promise<Uint8Array>;
};

const PDF_DIR = 'tests/fixtures/pdfs';
/** Slack allowed on each side of a page box before an item is dropped. */
const BOUNDS_TOLERANCE = 2;
/** Page counts are allowed to drift by one if a fixture is re-rendered. */
const PAGE_TOLERANCE = 1;
/** A page with less text than this is a figure page, not a text page. */
const MIN_PAGE_CHARS = 100;
/** Generous: measured E01 extraction is under 1 s. */
const E01_BUDGET_MS = 20_000;
const TOTAL_BUDGET_MS = 60_000;
const TIMEOUT_MS = 60_000;

interface CorpusPaper {
  readonly id: string;
  readonly producer: string;
  /** Measured with pdfjs-dist 6.5.438 and this extractor; 5.7.284 produced the same text. */
  readonly pages: number;
  /**
   * Pages measured under `MIN_PAGE_CHARS`, each checked by hand to be real:
   * E13 p32 is a figure-page caption ("Figure 5. RPAS disrupts ...") and p59 is
   * the "Figure Supplements:" divider; both carry only margin line numbers.
   */
  readonly sparsePages: number;
}

const PAPERS: readonly CorpusPaper[] = [
  { id: 'E01', producer: 'arXiv, two-column', pages: 15, sparsePages: 0 },
  { id: 'E05', producer: 'PLOS, single-column', pages: 6, sparsePages: 0 },
  { id: 'E13', producer: 'eLife, tagged PDF', pages: 72, sparsePages: 2 },
];

interface Extraction {
  readonly result: ExtractionResult;
  readonly durationMs: number;
}

const extractions = new Map<string, Promise<Extraction>>();

/** Extract once per paper; every test below shares the cached promise. */
function loadExtraction(id: string): Promise<Extraction> {
  const cached = extractions.get(id);
  if (cached !== undefined) return cached;

  const pending = readFile(`${PDF_DIR}/${id}.pdf`).then(async (buffer) => {
    // Copy out of the (pooled) Buffer so pdf.js owns a plain Uint8Array.
    const started = performance.now();
    const result = await extractPaper(new Uint8Array(buffer));
    return { result, durationMs: performance.now() - started };
  });
  extractions.set(id, pending);
  return pending;
}

function formatViolation(
  paper: CorpusPaper,
  kind: string,
  item: LayoutItem,
  detail: string,
): string {
  return `${paper.id} p${item.page} [${kind}] "${item.str.slice(0, 24)}": ${detail}`;
}

describe('countPdfPages keeps the picked bytes', () => {
  it('leaves the caller buffer whole when pdf.js detaches the one it receives', async () => {
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]); // "%PDF"
    const fakePdfJs: PdfJsHandle = {
      getDocument(params) {
        // pdf.js transfers `data.buffer` to its worker, which detaches it.
        structuredClone(params.data, { transfer: [params.data.buffer] });
        return {
          promise: Promise.resolve({
            numPages: 3,
            getPage: () => {
              throw new Error('countPdfPages must not read pages');
            },
            destroy: async () => {},
          }),
        };
      },
    };

    await expect(countPdfPages(bytes, { pdfjs: fakePdfJs })).resolves.toBe(3);
    expect(bytes.byteLength).toBe(4);
  });
});

for (const paper of PAPERS) {
  describe(`extraction on ${paper.id} (${paper.producer})`, () => {
    it(
      'reports one page range and one page layout per page',
      async () => {
        const { result } = await loadExtraction(paper.id);
        const { docText, layout, pages } = result;

        expect(result.extractorVersion).toBe(EXTRACTOR_VERSION);
        expect(layout.pageCount).toBeGreaterThanOrEqual(paper.pages - PAGE_TOLERANCE);
        expect(layout.pageCount).toBeLessThanOrEqual(paper.pages + PAGE_TOLERANCE);
        expect(layout.pages).toHaveLength(layout.pageCount);
        expect(pages).toHaveLength(layout.pageCount);

        const expectedPages = Array.from({ length: layout.pageCount }, (_, index) => index + 1);
        expect(layout.pages.map((page) => page.page)).toEqual(expectedPages);
        expect(pages.map((page) => page.page)).toEqual(expectedPages);

        // Measured: no item is dropped from any of the three fixtures.
        expect(result.warnings).toEqual([]);
        expect(docText.length).toBeGreaterThan(0);
      },
      TIMEOUT_MS,
    );

    it(
      'places every item box inside its page',
      async () => {
        const { result } = await loadExtraction(paper.id);
        const { items } = result.layout;
        const pageById = new Map(result.layout.pages.map((page) => [page.page, page]));

        expect(items.length).toBeGreaterThan(0);

        const violations: string[] = [];
        for (const item of items) {
          const page = pageById.get(item.page);
          if (page === undefined) {
            violations.push(`item on unknown page ${item.page}`);
            continue;
          }
          if (!(item.fontSize > 0)) {
            violations.push(formatViolation(paper, 'fontSize', item, `font size ${item.fontSize}`));
          }
          if (item.x < -BOUNDS_TOLERANCE) {
            violations.push(formatViolation(paper, 'left', item, `x ${item.x}`));
          }
          if (item.y < -BOUNDS_TOLERANCE) {
            violations.push(formatViolation(paper, 'top', item, `y ${item.y}`));
          }
          if (item.x + item.w > page.width + BOUNDS_TOLERANCE) {
            violations.push(
              formatViolation(paper, 'right', item, `x+w ${item.x + item.w} > ${page.width}`),
            );
          }
          if (item.y + item.h > page.height + BOUNDS_TOLERANCE) {
            violations.push(
              formatViolation(paper, 'bottom', item, `y+h ${item.y + item.h} > ${page.height}`),
            );
          }
        }
        expect(violations.slice(0, 5)).toEqual([]);
      },
      TIMEOUT_MS,
    );

    it(
      'assembles contiguous page ranges and item ranges that index docText exactly',
      async () => {
        const { result } = await loadExtraction(paper.id);
        const { docText } = result;
        const { items } = result.layout;
        const pageRanges = new Map(result.pages.map((range) => [range.page, range]));

        const violations: string[] = [];

        // Page ranges: ordered, non-overlapping, inside docText.
        let previousEnd = 0;
        for (const range of result.pages) {
          if (range.charStart < previousEnd) {
            violations.push(`page ${range.page} starts at ${range.charStart} < ${previousEnd}`);
          }
          if (range.charEnd < range.charStart) {
            violations.push(`page ${range.page} ends at ${range.charEnd} before it starts`);
          }
          if (range.charEnd > docText.length) {
            violations.push(`page ${range.page} ends at ${range.charEnd} > ${docText.length}`);
          }
          previousEnd = range.charEnd;
        }

        // Items: ordered by charStart (buildDocIndex binary-searches on it),
        // inside their page's range, and their slice is their own string.
        let previousStart = -1;
        for (const item of items) {
          if (item.charStart < previousStart) {
            violations.push(formatViolation(paper, 'order', item, `charStart ${item.charStart}`));
          }
          previousStart = item.charStart;

          if (item.charEnd <= item.charStart) {
            violations.push(formatViolation(paper, 'empty', item, 'charEnd <= charStart'));
          }
          if (docText.slice(item.charStart, item.charEnd) !== item.str) {
            violations.push(formatViolation(paper, 'slice', item, 'docText slice differs'));
          }

          const page = pageRanges.get(item.page);
          if (
            page !== undefined &&
            (item.charStart < page.charStart || item.charEnd > page.charEnd)
          ) {
            violations.push(
              formatViolation(
                paper,
                'page-range',
                item,
                `${item.charStart}..${item.charEnd} outside ${page.charStart}..${page.charEnd}`,
              ),
            );
          }
        }
        expect(violations.slice(0, 5)).toEqual([]);

        // Every page carries text. Figure-only pages are the documented exception.
        const sparse: number[] = [];
        for (const range of result.pages) {
          const chars = range.charEnd - range.charStart;
          if (chars < MIN_PAGE_CHARS) sparse.push(range.page);
          const pageItems = items.filter((item) => item.page === range.page).length;
          if (pageItems === 0) violations.push(`page ${range.page} has no items`);
        }
        expect(violations).toEqual([]);
        expect(sparse).toHaveLength(paper.sparsePages);
      },
      TIMEOUT_MS,
    );
  });
}

describe('extraction performance', () => {
  it(
    'extracts E01 well inside the budget',
    async () => {
      const { durationMs } = await loadExtraction('E01');
      expect(durationMs).toBeLessThan(E01_BUDGET_MS);
    },
    TIMEOUT_MS,
  );

  it(
    'extracts the three fixtures inside the file-wide budget',
    async () => {
      const extractionsForPapers = await Promise.all(
        PAPERS.map((paper) => loadExtraction(paper.id)),
      );
      const total = extractionsForPapers.reduce((sum, entry) => sum + entry.durationMs, 0);
      expect(total).toBeLessThan(TOTAL_BUDGET_MS);
    },
    TIMEOUT_MS,
  );
});

describe('anchor resolution end to end', () => {
  it(
    'resolves the abstract opener of E01 to exact rects on page 1',
    async () => {
      const { result } = await loadExtraction('E01');
      const doc = buildDocIndex({ docText: result.docText, layout: result.layout });
      const quote = 'The dominant sequence transduction models are based on';

      const match = resolveQuote(doc, quote);
      if (match === null) throw new Error(`resolveQuote found nothing for: ${quote}`);

      expect(match.method).toBe('exact');
      expect(match.confidence).toBe(1);
      expect(match.page).toBe(1);
      expect(match.quote).toBe(quote);
      expect(match.rects.length).toBeGreaterThanOrEqual(1);

      const page = result.layout.pages[0];
      if (page === undefined) throw new Error('E01 has no page layout for page 1');
      for (const rect of match.rects) {
        expect(rect.page).toBe(1);
        expect(rect.x).toBeGreaterThanOrEqual(-BOUNDS_TOLERANCE);
        expect(rect.y).toBeGreaterThanOrEqual(-BOUNDS_TOLERANCE);
        expect(rect.x + rect.w).toBeLessThanOrEqual(page.width + BOUNDS_TOLERANCE);
        expect(rect.y + rect.h).toBeLessThanOrEqual(page.height + BOUNDS_TOLERANCE);
      }

      // The whole quote sits on one typeset line of the left column.
      expect(match.rects).toHaveLength(1);

      // Orientation check: with a top-left origin the title must sit above the
      // abstract. A flipped y conversion would invert this.
      const title = result.layout.items.find(
        (item) => item.str.trim() === 'Attention Is All You Need',
      );
      if (title === undefined) throw new Error('E01 has no title item');
      const rect = match.rects[0];
      if (rect === undefined) throw new Error('E01 match has no rect');
      expect(rect.y).toBeGreaterThan(title.y);
      expect(rect.y).toBeLessThan(page.height);
    },
    TIMEOUT_MS,
  );
});
