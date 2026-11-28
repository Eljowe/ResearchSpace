/**
 * ocr-eval.ts — recognition quality on a real PDF, offline (TASKS M8-06).
 *
 *   node scripts/ocr-eval.ts <pdf> [--truth <file.txt>] [--compare-text-layer]
 *     [--dpi 300] [--pages 1-3,7] [--max-pages 5]
 *
 * The number this prints is the one future OCR changes are judged against, so
 * it runs the same code the app runs: pdf.js rasterises each selected page with
 * `@napi-rs/canvas`, the OCR engine recognises the RGBA bitmap through its
 * in-process Node path (no worker), and `assembleOcrPage` / `mergeOcrPages`
 * build an ordinary extraction result from an empty base. Assembly is never
 * reimplemented here.
 *
 * The pdf.js decoder modules (JPX, JBIG2, CCITT, ICC) are read from
 * `node_modules/pdfjs-dist/wasm/`, the same files the app serves from
 * `public/pdfjs/wasm`, so an image-only page rasterises as the webview will see
 * it rather than as a blank sheet.
 *
 * Accuracy has two honest references:
 *  - `--truth <file.txt>` compares against a supplied ground truth. The file is
 *    one block for the recognised pages, or form-feed (`\f`) separated pages in
 *    the same order as the selected pages.
 *  - `--compare-text-layer` uses the PDF's own pdf.js text for each recognised
 *    page. On a digital fixture this is the honest number available today: it
 *    measures exactly the OCR-vs-native gap. On a scan it would measure
 *    nothing, so the line says which reference was used.
 *
 * Reported: page count and thin pages, recognised characters, chars/second,
 * ms/page, an approximate engine start time, WER and CER over the reference,
 * and the anchor resolve report over sampled reference sentences (can a sentence
 * from the reference still be located in the recognised text?).
 *
 * `--max-pages` (default 5) bounds every run, so an accidental 1,000-page PDF
 * cannot turn into a 1,000-page eval. Exit code is non-zero only on a hard
 * failure (unreadable input, bad arguments, render or engine failure, a merged
 * result that misses the extraction schema). A poor score exits 0 — this is a
 * measurement, not a gate.
 *
 * No network, no writes. Text is never printed beyond a short excerpt on a
 * schema failure; other errors name lengths and hashes (AGENTS section 9).
 */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import * as canvasModule from '@napi-rs/canvas';
import { registerTsResolveHook } from './lib/ts-hook.ts';
import type { LayoutItem } from '../src/lib/anchor/types.ts';
import type { OcrExtractionLike } from '../src/lib/ocr/merge.ts';
import { pdfDocumentOptions } from '../src/services/pdf/documentOptions.ts';

// Before the first import of `src/`, so extensionless relative imports resolve.
registerTsResolveHook();

const PDFJS_LEGACY_BUILD = 'pdfjs-dist/legacy/build/pdf.mjs';
/**
 * pdf.js fetches its decoder modules (JPX, JBIG2, CCITT-G4, ICC profiles) at
 * render time from `wasmUrl`, mirrored from `public/pdfjs/wasm` in the app. The
 * files ship in `node_modules/pdfjs-dist/wasm/`, so point at that directory and
 * read it from disk: without the decoders an image-only page rasterises blank
 * and the eval would measure OCR over white pixels.
 */
const PDFJS_WASM_DIR = new URL('../node_modules/pdfjs-dist/wasm/', import.meta.url);
/** Mirrors `MIN_CHARS_PER_PAGE` in `src/services/pdf/diagnostics.ts`. */
const THIN_CHARS_PER_PAGE = 100;
const DEFAULT_DPI = 300;
const MIN_DPI = 72;
const MAX_DPI = 600;
const DEFAULT_MAX_PAGES = 5;
/** Sentences sampled for the anchor report; sampling is deterministic. */
const ANCHOR_SAMPLE_SIZE = 20;
const EXCERPT_CHARS = 60;

const USAGE =
  'usage: node scripts/ocr-eval.ts <pdf> [--truth <file.txt>] [--compare-text-layer] ' +
  '[--dpi 300] [--pages 1-3,7] [--max-pages 5]';

class UsageError extends Error {}
class EvalFailure extends Error {}

interface Options {
  readonly pdfPath: string;
  readonly truthPath: string | null;
  readonly compareTextLayer: boolean;
  readonly dpi: number;
  readonly pages: string | null;
  readonly maxPages: number;
}

interface PdfViewport {
  width: number;
  height: number;
}

interface PdfPage {
  getViewport(params: { scale: number }): PdfViewport;
  getTextContent(): Promise<{ items: readonly unknown[] }>;
  render(params: { canvasContext: unknown; viewport: PdfViewport }): { promise: Promise<void> };
  cleanup?(): void;
}

interface PdfDocument {
  readonly numPages: number;
  getPage(pageNumber: number): Promise<PdfPage>;
  destroy(): Promise<void>;
}

interface PdfJsModule {
  getDocument(params: {
    data: Uint8Array;
    verbosity?: number;
    isEvalSupported?: boolean;
    /** Never run the PDF's embedded JavaScript (GHSA-hq66-cqwq-w95j). */
    enableScripting?: boolean;
    CanvasFactory?: unknown;
    /** Directory the decoder modules are fetched from, with a trailing slash. */
    wasmUrl?: string;
    /** Read CMap, font and wasm files with `fetch` even in the Node path. */
    useWorkerFetch?: boolean;
  }): { promise: Promise<PdfDocument> };
}

/** RGBA as the engine wants it, plus the page box in PDF points. */
interface RenderedPage {
  readonly width: number;
  readonly height: number;
  readonly ptWidth: number;
  readonly ptHeight: number;
  readonly rgba: Uint8ClampedArray;
  readonly rasterMs: number;
}

interface PageRun {
  readonly page: number;
  readonly text: string;
  readonly items: LayoutItem[];
  readonly confidence: number;
  readonly ocrMs: number;
  readonly rasterMs: number;
}

interface Comparison {
  readonly label: string;
  readonly reference: string;
  readonly hypothesis: string;
}

interface ReferenceComparison {
  readonly comparisons: Comparison[];
  readonly description: string;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

function numericOption(name: string, value: string | undefined): number {
  if (value === undefined) throw new UsageError(`${name} needs a value`);
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new UsageError(`${name} must be a number, got "${value}"`);
  return parsed;
}

function parseArgs(argv: readonly string[]): Options {
  let pdfPath: string | null = null;
  let truthPath: string | null = null;
  let compareTextLayer = false;
  let dpi = DEFAULT_DPI;
  let pages: string | null = null;
  let maxPages = DEFAULT_MAX_PAGES;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    if (arg === '--truth') {
      truthPath = argv[index + 1] ?? null;
      if (truthPath === null) throw new UsageError('--truth needs a file path');
      index += 1;
    } else if (arg === '--compare-text-layer') {
      compareTextLayer = true;
    } else if (arg === '--dpi') {
      dpi = numericOption('--dpi', argv[index + 1]);
      index += 1;
    } else if (arg === '--pages') {
      pages = argv[index + 1] ?? null;
      if (pages === null) throw new UsageError('--pages needs a page list such as 1-3,7');
      index += 1;
    } else if (arg === '--max-pages') {
      maxPages = numericOption('--max-pages', argv[index + 1]);
      index += 1;
    } else if (arg.startsWith('-')) {
      throw new UsageError(`unknown option ${arg}`);
    } else if (pdfPath === null) {
      pdfPath = arg;
    } else {
      throw new UsageError(`unexpected argument ${arg}`);
    }
  }

  if (pdfPath === null) throw new UsageError('no PDF given');
  if (truthPath !== null && compareTextLayer) {
    throw new UsageError('--truth and --compare-text-layer are different references; pass one');
  }
  if (dpi < MIN_DPI || dpi > MAX_DPI) {
    throw new UsageError(`--dpi must be between ${MIN_DPI} and ${MAX_DPI}, got ${dpi}`);
  }
  if (!Number.isInteger(maxPages) || maxPages < 1) {
    throw new UsageError(`--max-pages must be a whole number of pages, got ${maxPages}`);
  }

  return { pdfPath, truthPath, compareTextLayer, dpi, pages, maxPages };
}

function parsePageList(spec: string, pageCount: number): number[] {
  const pages = new Set<number>();
  for (const part of spec.split(',')) {
    const entry = part.trim();
    if (entry.length === 0) throw new UsageError(`--pages has an empty entry in "${spec}"`);
    const range = /^(\d+)(?:-(\d+))?$/u.exec(entry);
    if (range === null) throw new UsageError(`--pages entry "${entry}" is not N or N-M`);
    const from = Number(range[1]);
    const to = range[2] === undefined ? from : Number(range[2]);
    if (from < 1 || to < from || to > pageCount) {
      throw new UsageError(`--pages entry "${entry}" is outside 1..${pageCount}`);
    }
    for (let pageNumber = from; pageNumber <= to; pageNumber += 1) pages.add(pageNumber);
  }
  return [...pages].sort((a, b) => a - b);
}

function selectPages(spec: string | null, pageCount: number, maxPages: number): number[] {
  if (spec === null) {
    const count = Math.min(pageCount, maxPages);
    return Array.from({ length: count }, (_value, index) => index + 1);
  }
  const pages = parsePageList(spec, pageCount);
  if (pages.length > maxPages) {
    throw new UsageError(
      `--pages selects ${pages.length} pages, over --max-pages ${maxPages}; raise the cap on purpose`,
    );
  }
  return pages;
}

/** `1-3,7` for an ascending page list. */
function formatPageList(pages: readonly number[]): string {
  const parts: string[] = [];
  let index = 0;
  while (index < pages.length) {
    const first = pages[index] ?? 0;
    let last = first;
    while (pages[index + 1] === last + 1) {
      index += 1;
      last = pages[index] ?? last;
    }
    parts.push(first === last ? String(first) : `${first}-${last}`);
    index += 1;
  }
  return parts.join(',');
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

interface CanvasEntry {
  canvas: unknown;
  context: unknown;
}

interface MutableCanvas {
  width: number;
  height: number;
}

/**
 * pdf.js's own Node factory loads whichever `@napi-rs/canvas` resolves from
 * `pdfjs-dist`, which npm nests separately from the pinned devDependency. This
 * factory makes every canvas — the page and pdf.js's internal temporary ones —
 * come from the same module, so a `Path2D` is never drawn on a foreign context.
 */
class NapiCanvasFactory {
  create(width: number, height: number): CanvasEntry {
    const canvas = canvasModule.createCanvas(width, height);
    return {
      canvas,
      context: canvas.getContext('2d', { willReadFrequently: true }),
    };
  }

  reset(entry: CanvasEntry, width: number, height: number): void {
    const canvas = entry.canvas as MutableCanvas;
    canvas.width = width;
    canvas.height = height;
  }

  destroy(entry: CanvasEntry): void {
    const canvas = entry.canvas as MutableCanvas;
    canvas.width = 0;
    canvas.height = 0;
    entry.canvas = null;
    entry.context = null;
  }
}

/**
 * pdf.js reads `wasmUrl` files through `fetch`, and Node's `fetch` rejects the
 * `file:` scheme. Serve those reads from disk instead. Only the decoder files
 * arrive this way, and the script exits when it is done, so the shim stays
 * installed for the process and nothing is restored.
 */
function installFileFetch(): void {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (...args: Parameters<typeof fetch>): Promise<Response> => {
    const input = args[0];
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith('file:')) return originalFetch(...args);
    return new Response(new Uint8Array(await readFile(new URL(url))));
  };
}

/**
 * pdf.js polyfills these globals only when they are absent, from the nested
 * `@napi-rs/canvas` it resolves itself. Install the pinned module first instead,
 * so the whole render uses one canvas implementation.
 */
function installCanvasGlobals(): void {
  const globals = globalThis as unknown as Record<string, unknown>;
  if (globals.DOMMatrix === undefined) globals.DOMMatrix = canvasModule.DOMMatrix;
  if (globals.ImageData === undefined) globals.ImageData = canvasModule.ImageData;
  if (globals.Path2D === undefined) globals.Path2D = canvasModule.Path2D;
}

async function renderPage(page: PdfPage, dpi: number): Promise<RenderedPage> {
  const base = page.getViewport({ scale: 1 });
  const viewport = page.getViewport({ scale: dpi / 72 });
  const width = Math.max(1, Math.ceil(viewport.width));
  const height = Math.max(1, Math.ceil(viewport.height));

  const canvas = canvasModule.createCanvas(width, height);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, width, height);

  const started = performance.now();
  await page.render({ canvasContext: context, viewport }).promise;
  const rasterMs = performance.now() - started;
  page.cleanup?.();

  const rgba = context.getImageData(0, 0, width, height).data;
  return { width, height, ptWidth: base.width, ptHeight: base.height, rgba, rasterMs };
}

// ---------------------------------------------------------------------------
// Merged extraction
// ---------------------------------------------------------------------------

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** The page a zod issue points at, read from the merged result itself. */
function pageOfIssue(merged: OcrExtractionLike, path: readonly PropertyKey[]): number | null {
  const [root, group, index] = path;
  if (root === 'pages' && typeof index === 'number') return index + 1;
  if (root === 'layout' && group === 'pages' && typeof index === 'number') return index + 1;
  if (root === 'layout' && group === 'items' && typeof index === 'number') {
    return merged.layout.items[index]?.page ?? null;
  }
  return null;
}

/** A short quoted excerpt is allowed only here, to name what the schema rejected. */
function excerptOfIssue(merged: OcrExtractionLike, path: readonly PropertyKey[]): string {
  const [root, group, index] = path;
  if (root !== 'layout' || group !== 'items' || typeof index !== 'number') return '';
  const item = merged.layout.items[index];
  if (item === undefined) return '';
  return `, item "${item.str.slice(0, EXCERPT_CHARS)}"`;
}

function parseMerged(
  merged: OcrExtractionLike,
  schema: {
    safeParse(
      value: unknown,
    ):
      | { success: true; data: unknown }
      | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } };
  },
): unknown {
  const parsed = schema.safeParse(merged);
  if (parsed.success) return parsed.data;

  const issue = parsed.error.issues[0];
  const path = issue?.path ?? [];
  const page = pageOfIssue(merged, path);
  const where = page === null ? 'document' : `page ${page}`;
  throw new EvalFailure(
    `merged extraction does not match the extraction schema: ${where}: ` +
      `${path.map(String).join('.')}: ${issue?.message ?? 'invalid value'} ` +
      `(docText ${merged.docText.length} chars, sha256 ${sha256Hex(merged.docText).slice(0, 16)}` +
      `${excerptOfIssue(merged, path)})`,
  );
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[(sorted.length - 1) >> 1] ?? 0;
}

function ms(value: number): string {
  return `${Math.round(value)} ms`;
}

async function textLayerComparison(
  extraction: { docText: string; pages: readonly { charStart: number; charEnd: number }[] },
  runs: readonly PageRun[],
): Promise<ReferenceComparison> {
  const comparisons = runs.map((run) => {
    const range = extraction.pages[run.page - 1];
    return {
      label: `page ${run.page}`,
      reference:
        range === undefined ? '' : extraction.docText.slice(range.charStart, range.charEnd),
      hypothesis: run.text,
    };
  });
  return {
    comparisons,
    description: 'PDF text layer via pdf.js (--compare-text-layer)',
  };
}

async function truthComparison(
  path: string,
  runs: readonly PageRun[],
): Promise<ReferenceComparison> {
  let text: string;
  try {
    text = new TextDecoder().decode(await readFile(path));
  } catch {
    throw new EvalFailure(`cannot read truth file ${path}`);
  }

  // `pdftotext` separates pages with a form feed; use it when the page counts agree.
  const chunks = text.split('\f');
  while (chunks.length > 1 && (chunks[chunks.length - 1] ?? '').trim().length === 0) chunks.pop();
  if (chunks.length > 1 && chunks.length === runs.length) {
    return {
      comparisons: runs.map((run, index) => ({
        label: `page ${run.page}`,
        reference: chunks[index] ?? '',
        hypothesis: run.text,
      })),
      description: `--truth ${path} (${chunks.length} form-feed separated pages)`,
    };
  }

  return {
    comparisons: [
      {
        label: 'document',
        reference: text,
        hypothesis: runs.map((run) => run.text).join('\n'),
      },
    ],
    description:
      chunks.length > 1
        ? `--truth ${path} (one block: ${chunks.length} form-feed pages for ` +
          `${runs.length} recognised page(s))`
        : `--truth ${path}`,
  };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));

  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await readFile(options.pdfPath));
  } catch {
    throw new EvalFailure(`cannot read ${options.pdfPath} (is it a fixture PDF?)`);
  }
  // pdf.js may transfer the buffer it is given; keep a private copy for the
  // render pass so extraction cannot detach it.
  const renderBytes = new Uint8Array(bytes);

  installCanvasGlobals();
  installFileFetch();
  const pdfjs = (await import(PDFJS_LEGACY_BUILD)) as PdfJsModule;

  const { extractPaper } = await import('../src/services/pdf/extract.ts');
  const { EXTRACTOR_VERSION, extractionResultSchema } =
    await import('../src/services/pdf/schema.ts');
  const { assembleOcrPage } = await import('../src/lib/ocr/assemble.ts');
  const { mergeOcrPages, ocrExtractorVersion } = await import('../src/lib/ocr/merge.ts');
  const {
    anchorResolveReport,
    characterErrorRate,
    combineErrorRates,
    sampleGroundTruthSentences,
    wordErrorRate,
  } = await import('../src/lib/ocr/metrics.ts');
  const { buildDocIndex } = await import('../src/lib/anchor/docIndex.ts');
  const { OCR_ASSETS } = await import('../src/services/ocr/assets.ts');
  const { createOcrEngine } = await import('../src/services/ocr/engine.ts');

  const extraction = await extractPaper(bytes, {
    // Extraction reads no images, but its own default would point pdf.js at the
    // app's browser-relative decoder path; this handle keeps every decoder read
    // on the directory the shim can serve.
    pdfjs: {
      getDocument: (params) => pdfjs.getDocument({ ...params, wasmUrl: PDFJS_WASM_DIR.href }),
    },
  });
  const pageCount = extraction.layout.pageCount;
  const thinPages = extraction.pages
    .filter((range) => range.charEnd - range.charStart < THIN_CHARS_PER_PAGE)
    .map((range) => range.page);

  console.log(`OCR eval - ${options.pdfPath}`);
  console.log(`document: ${pageCount} pages, ${extraction.docText.length} text-layer chars`);
  console.log(
    `thin pages (<${THIN_CHARS_PER_PAGE} chars): ` +
      (thinPages.length === 0 ? 'none' : `${thinPages.length} - ${formatPageList(thinPages)}`),
  );

  const selected = selectPages(options.pages, pageCount, options.maxPages);
  console.log(
    `selected: ${formatPageList(selected)} at ${options.dpi} dpi ` +
      `(${selected.length} page(s), cap ${options.maxPages})`,
  );
  console.log('');

  const langAsset = OCR_ASSETS.find((asset) => asset.name === 'eng.traineddata.gz');
  if (langAsset === undefined) {
    throw new EvalFailure('the OCR asset list has no eng traineddata entry');
  }
  const assetBase = langAsset.source.slice(0, langAsset.source.lastIndexOf('/'));
  console.log(`engine: tesseract.js eng, assets ${assetBase}`);

  const engine = createOcrEngine({ langs: ['eng'], assetBase });

  const task = pdfjs.getDocument({
    // The shared hardened options: no eval, and never the PDF's own JavaScript.
    ...pdfDocumentOptions(renderBytes, { wasmUrl: PDFJS_WASM_DIR.href }),
    CanvasFactory: NapiCanvasFactory,
    // The decoders are fetched while a page renders. `useWorkerFetch` keeps that
    // read on `fetch` (where the file: shim answers); the Node default would
    // take pdf.js's non-fetch binary factory and the shim would never run.
    useWorkerFetch: true,
  });
  const document = await task.promise;

  const runs: PageRun[] = [];
  const recognised: { page: number; text: string; items: LayoutItem[] }[] = [];
  let initMs: number | null = null;

  try {
    for (const pageNumber of selected) {
      const page = await document.getPage(pageNumber);
      const rendered = await renderPage(page, options.dpi);

      const started = performance.now();
      let result;
      try {
        result = await engine.recognizePage({
          width: rendered.width,
          height: rendered.height,
          rgba: rendered.rgba,
        });
      } catch (error) {
        throw new EvalFailure(`page ${pageNumber}: OCR failed: ${messageOf(error)}`);
      }
      // The engine starts lazily on the first call; tesseract's own recognise
      // time is the part that is not start-up.
      if (initMs === null) {
        initMs = Math.max(0, performance.now() - started - result.durationMs);
      }

      const assembled = assembleOcrPage({
        page: pageNumber,
        pageSize: { width: rendered.ptWidth, height: rendered.ptHeight },
        result,
        pixelsPerPoint: options.dpi / 72,
      });
      const ocrMs = performance.now() - started;

      runs.push({
        page: pageNumber,
        text: assembled.text,
        items: assembled.items,
        confidence: result.confidence,
        ocrMs,
        rasterMs: rendered.rasterMs,
      });
      recognised.push({ page: pageNumber, text: assembled.text, items: assembled.items });

      console.log(
        `  page ${pageNumber}: ${assembled.text.length} chars, ${ms(ocrMs)} ` +
          `(raster ${ms(rendered.rasterMs)}), confidence ${Math.round(result.confidence)}`,
      );
    }
  } finally {
    engine.dispose();
    await document.destroy().catch(() => undefined);
  }

  const base: OcrExtractionLike = {
    extractorVersion: EXTRACTOR_VERSION,
    docText: '',
    pages: extraction.pages.map((range) => ({ page: range.page, charStart: 0, charEnd: 0 })),
    layout: { pageCount, pages: extraction.layout.pages, items: [] },
    warnings: [],
  };
  const merged = mergeOcrPages(base, recognised, {
    extractorVersion: ocrExtractorVersion(EXTRACTOR_VERSION),
  });
  const result = parseMerged(merged, extractionResultSchema) as {
    docText: string;
    layout: {
      pageCount: number;
      pages: { page: number; width: number; height: number }[];
      items: LayoutItem[];
    };
  };

  const totalChars = runs.reduce((sum, run) => sum + run.text.length, 0);
  const totalOcrMs = runs.reduce((sum, run) => sum + run.ocrMs, 0);
  const perPageMs = runs.map((run) => run.ocrMs);
  const rasterMs = runs.map((run) => run.rasterMs);
  const charsPerSecond = totalOcrMs > 0 ? (totalChars / totalOcrMs) * 1000 : 0;

  console.log('');
  console.log(
    `recognised: ${runs.length} page(s), ${totalChars} chars, ` +
      `${Math.round(charsPerSecond)} chars/s, extractor ${merged.extractorVersion}`,
  );
  console.log(
    `timing: ms/page min ${ms(Math.min(...perPageMs))}, median ${ms(median(perPageMs))}, ` +
      `max ${ms(Math.max(...perPageMs))}; raster median ${ms(median(rasterMs))}; ` +
      `engine init ~${initMs === null ? 'n/a' : ms(initMs)}`,
  );

  let comparison: ReferenceComparison | null = null;
  if (options.compareTextLayer) {
    comparison = await textLayerComparison(extraction, runs);
  } else if (options.truthPath !== null) {
    comparison = await truthComparison(options.truthPath, runs);
  }

  let wer: { errors: number; length: number; rate: number } | null = null;
  let cer: { errors: number; length: number; rate: number } | null = null;
  let anchors: {
    total: number;
    exact: number;
    fuzzy: number;
    orphan: number;
    rate: number;
    orphanMedianOffset: number | null;
    docLength: number;
  } | null = null;

  if (comparison === null) {
    console.log('');
    console.log('accuracy: not measured (pass --truth <file.txt> or --compare-text-layer)');
  } else {
    const wordRates = comparison.comparisons.map((entry) =>
      wordErrorRate(entry.reference, entry.hypothesis),
    );
    const charRates = comparison.comparisons.map((entry) =>
      characterErrorRate(entry.reference, entry.hypothesis),
    );
    wer = combineErrorRates(wordRates);
    cer = combineErrorRates(charRates);

    console.log('');
    console.log(`reference: ${comparison.description}`);
    if (comparison.comparisons.length > 1) {
      console.log('  page   ocr-chars  ref-chars    WER    CER');
      for (const [index, entry] of comparison.comparisons.entries()) {
        const wordRate = wordRates[index];
        const charRate = charRates[index];
        console.log(
          `  ${entry.label.padEnd(6)} ${String(entry.hypothesis.length).padStart(9)} ` +
            `${String(entry.reference.length).padStart(10)} ` +
            `${(wordRate?.rate ?? 0).toFixed(3).padStart(6)} ` +
            `${(charRate?.rate ?? 0).toFixed(3).padStart(6)}`,
        );
      }
    }
    console.log(
      `WER ${wer.rate.toFixed(3)} (${wer.errors} word errors / ${wer.length} reference words)`,
    );
    console.log(
      `CER ${cer.rate.toFixed(3)} (${cer.errors} char errors / ${cer.length} reference chars)`,
    );

    const referenceText = comparison.comparisons.map((entry) => entry.reference).join('\n');
    const sentences = sampleGroundTruthSentences(referenceText, ANCHOR_SAMPLE_SIZE);
    try {
      const doc = buildDocIndex({ docText: result.docText, layout: result.layout });
      anchors = anchorResolveReport(doc, sentences);
    } catch (error) {
      throw new EvalFailure(`recognised document is not a valid anchor index: ${messageOf(error)}`);
    }

    console.log(
      `anchors: ${anchors.total} sentence(s) sampled from the reference, exact ${anchors.exact}, ` +
        `fuzzy ${anchors.fuzzy}, orphan ${anchors.orphan}, ` +
        `resolved ${(anchors.rate * 100).toFixed(1)}%`,
    );
    console.log(
      anchors.total === 0
        ? '  no reference sentence was long enough to sample'
        : `  unresolved probe median offset ${
            anchors.orphanMedianOffset === null ? 'not located' : String(anchors.orphanMedianOffset)
          } of ${anchors.docLength} chars`,
    );
  }

  const summary = [
    `pages ${formatPageList(selected)}`,
    `${runs.length} recognised`,
    `${totalChars} chars`,
    `${ms(median(perPageMs))}/page median`,
  ];
  if (wer !== null) summary.push(`WER ${wer.rate.toFixed(3)}`);
  if (cer !== null) summary.push(`CER ${cer.rate.toFixed(3)}`);
  if (anchors !== null) {
    summary.push(
      `anchors ${(anchors.rate * 100).toFixed(1)}% (${anchors.exact + anchors.fuzzy}/${anchors.total})`,
    );
  }
  console.log('');
  console.log(`summary: ${summary.join(', ')}`);
  return 0;
}

const exitCode = await main().catch((error: unknown) => {
  const message = messageOf(error);
  if (error instanceof UsageError) {
    console.error(`ocr-eval: ${message}`);
    console.error(USAGE);
  } else {
    console.error(`ocr-eval failed: ${message}`);
  }
  console.log(`summary: failed - ${message.split('\n')[0] ?? message}`);
  return error instanceof UsageError ? 2 : 1;
});
process.exit(exitCode);
