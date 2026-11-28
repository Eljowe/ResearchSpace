/**
 * PDF text extraction (ARCHITECTURE section 5, steps 5-6).
 *
 * Turns a PDF's bytes into `docText` plus the text-layer layout the anchor
 * resolver draws on. Everything is pure computation over an injected pdf.js
 * handle: no React, no Tauri, no DOM, so the same code runs in plain Node (the
 * integration test and `scripts/extract-fixture.ts`) and inside a web worker
 * (`src/workers/pdf.worker.ts`), which passes its bundled pdf.js module.
 *
 * Coordinates are PDF points (1/72 inch) with a top-left origin, which is what
 * `rectsForRange` expects: the overlay only has to scale them by `viewport.scale`.
 *
 * Text assembly is deliberately flat: items are concatenated in the order
 * pdf.js reports them, one item per line, so `docText` reproduces the text layer
 * verbatim and every item's `charStart`/`charEnd` is exact. The normaliser
 * collapses the resulting newlines, so a quote that crosses a line break still
 * matches in normalised space.
 */

import type { LayoutItem, PageLayout, PaperLayout } from '../../lib/anchor/types';
import { pdfPageCountVerdict } from '../../lib/pdf/limits';
import { pdfDocumentOptions, type PdfDocumentOptions } from './documentOptions';
import { releasePdfDocument } from './lifecycle';
import {
  EXTRACTOR_VERSION,
  extractionResultSchema,
  type ExtractionResult,
  type PageText,
} from './schema';

/**
 * The slice of pdf.js this module uses. Declared structurally so the web worker
 * can hand over its bundled module (legacy or modern build) without the core
 * depending on a module path that only exists in one environment.
 */
export interface PdfJsHandle {
  getDocument(params: PdfDocumentParams): PdfLoadingTask;
}

/**
 * The parameter object `getDocument` receives. Alias of the shared options so
 * every environment (Node, worker, reader) opens a PDF with the same hardened
 * switches; see `documentOptions.ts` for why they exist.
 */
export type PdfDocumentParams = PdfDocumentOptions;

export interface PdfLoadingTask {
  readonly promise: Promise<PdfTextDocument>;
  destroy?(): Promise<void>;
}

export interface PdfTextDocument {
  readonly numPages: number;
  getPage(pageNumber: number): Promise<PdfTextPage>;
  /**
   * pdf.js 6 moved teardown here (`PDFDocumentProxy.loadingTask`); 5 exposed it
   * on the document. `releasePdfDocument` accepts either shape.
   */
  readonly loadingTask?: { destroy?(): Promise<void> };
  destroy?(): Promise<void>;
}

export interface PdfTextPage {
  getViewport(params: { scale: number }): { width: number; height: number };
  getTextContent(): Promise<{ items: readonly unknown[] }>;
}

export interface ExtractOptions {
  /**
   * pdf.js module handle. Omitted in Node, where the legacy ESM build is loaded
   * lazily; the web worker always injects its own.
   */
  readonly pdfjs?: PdfJsHandle;
  /**
   * Slack in PDF points around each page box before an item is dropped. Real
   * producer PDFs place descenders and rotated runs a fraction of a point
   * outside the box, so this is not zero.
   */
  readonly boundsTolerance?: number;
}

export type PdfExtractionErrorCode =
  'E_PDF_EMPTY' | 'E_PDF_UNAVAILABLE' | 'E_PDF_LOAD' | 'E_PDF_TOO_LARGE';

export class PdfExtractionError extends Error {
  readonly code: PdfExtractionErrorCode;

  constructor(code: PdfExtractionErrorCode, message: string) {
    super(message);
    this.name = 'PdfExtractionError';
    this.code = code;
  }
}

const DEFAULT_BOUNDS_TOLERANCE = 2;
/** Node-friendly build: no top-level-await or newer-syntax requirements. */
const PDFJS_LEGACY_BUILD = 'pdfjs-dist/legacy/build/pdf.mjs';
const BOLD_RE = /bold/i;

let defaultPdfJs: Promise<PdfJsHandle> | undefined;

function isPdfJsHandle(value: unknown): value is PdfJsHandle {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as { getDocument?: unknown };
  return typeof candidate.getDocument === 'function';
}

/**
 * Load the legacy pdf.js ESM build once per process. The specifier is held in a
 * variable so the bundler leaves this Node-only path alone (`@vite-ignore`);
 * browser callers supply the handle instead.
 */
function loadDefaultPdfJs(): Promise<PdfJsHandle> {
  defaultPdfJs ??= (async () => {
    const moduleId = PDFJS_LEGACY_BUILD;
    const loaded: unknown = await import(/* @vite-ignore */ moduleId);
    if (!isPdfJsHandle(loaded)) {
      throw new PdfExtractionError(
        'E_PDF_UNAVAILABLE',
        `${moduleId} does not expose getDocument()`,
      );
    }
    return loaded;
  })();
  return defaultPdfJs;
}

interface Matrix {
  readonly a: number;
  readonly b: number;
  readonly c: number;
  readonly d: number;
  readonly e: number;
  readonly f: number;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** A text matrix `[a, b, c, d, e, f]`, or null when the item does not carry six numbers. */
function readMatrix(values: unknown): Matrix | null {
  if (!Array.isArray(values)) return null;
  const a = finiteNumber(values[0]);
  const b = finiteNumber(values[1]);
  const c = finiteNumber(values[2]);
  const d = finiteNumber(values[3]);
  const e = finiteNumber(values[4]);
  const f = finiteNumber(values[5]);
  if (a === null || b === null || c === null || d === null || e === null || f === null) {
    return null;
  }
  return { a, b, c, d, e, f };
}

interface TextPiece {
  readonly str: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly fontSize: number;
  readonly bold: boolean;
}

type PieceRead =
  | { readonly kind: 'text'; readonly piece: TextPiece }
  | { readonly kind: 'ignore' }
  | { readonly kind: 'dropped'; readonly reason: string };

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * Convert one `getTextContent()` item into a layout box.
 *
 * Font size is the x-axis scale of the text matrix, `hypot(a, b)`. Unlike the
 * `d` component it stays positive and non-zero for rotated text, and it is the
 * size that `rectsForRange` compares vertical jumps against. The item's top is
 * `pageHeight - f - fontSize`, because `f` is the baseline in PDF user space
 * (bottom-left origin) and the box extends one em above it.
 */
function readPiece(
  raw: unknown,
  pageWidth: number,
  pageHeight: number,
  tolerance: number,
): PieceRead {
  if (typeof raw !== 'object' || raw === null) return { kind: 'ignore' };
  const item = raw as { str?: unknown; transform?: unknown; width?: unknown; fontName?: unknown };
  // Marked-content markers are objects with a `type` and no `str`.
  if (typeof item.str !== 'string' || item.str.length === 0) return { kind: 'ignore' };

  const matrix = readMatrix(item.transform);
  if (matrix === null) {
    return { kind: 'dropped', reason: `"${item.str.slice(0, 24)}" has no usable transform` };
  }

  const fontSize = Math.hypot(matrix.a, matrix.b) || Math.hypot(matrix.c, matrix.d);
  if (!(fontSize > 0)) {
    return { kind: 'dropped', reason: `"${item.str.slice(0, 24)}" has a zero font scale` };
  }

  const w = finiteNumber(item.width);
  const piece: TextPiece = {
    str: item.str,
    x: matrix.e,
    y: pageHeight - matrix.f - fontSize,
    w: w !== null && w > 0 ? w : 0,
    h: fontSize,
    fontSize,
    bold: typeof item.fontName === 'string' && BOLD_RE.test(item.fontName),
  };

  const outside =
    piece.x < -tolerance ||
    piece.y < -tolerance ||
    piece.x + piece.w > pageWidth + tolerance ||
    piece.y + piece.h > pageHeight + tolerance;
  if (outside) {
    return {
      kind: 'dropped',
      reason:
        `"${piece.str.slice(0, 24)}" at ` +
        `(${round1(piece.x)}, ${round1(piece.y)}, w ${round1(piece.w)}, h ${round1(piece.h)}) ` +
        `outside ${round1(pageWidth)} x ${round1(pageHeight)}`,
    };
  }

  return { kind: 'text', piece };
}

async function readDocument(
  document: PdfTextDocument,
  tolerance: number,
): Promise<ExtractionResult> {
  const items: LayoutItem[] = [];
  const pages: PageText[] = [];
  const pageLayouts: PageLayout[] = [];
  const warnings: string[] = [];
  let docText = '';

  // Page-count guard (ARCHITECTURE section 13): refuse an oversized document
  // before the page loop, so a 2,000-page file costs one parse, not minutes of
  // extraction. 801-1,000 pages is accepted with a document-level warning.
  const pageVerdict = pdfPageCountVerdict(document.numPages);
  if (pageVerdict.status === 'refuse') {
    throw new PdfExtractionError(
      'E_PDF_TOO_LARGE',
      `This PDF has ${pageVerdict.pageCount} pages, over the ${pageVerdict.limit}-page limit. Split the document, or open it in another reader.`,
    );
  }
  if (pageVerdict.status === 'warn') {
    warnings.push(
      `document: ${pageVerdict.pageCount} pages is over the ${pageVerdict.threshold}-page threshold; extraction may take longer`,
    );
  }

  for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
    const page = await document.getPage(pageNumber);
    const viewport = page.getViewport({ scale: 1 });
    const pageStart = docText.length;

    if (!(viewport.width > 0) || !(viewport.height > 0)) {
      warnings.push(
        `page ${pageNumber}: empty page box (${round1(viewport.width)} x ${round1(viewport.height)})`,
      );
      pageLayouts.push({
        page: pageNumber,
        width: Math.max(viewport.width, 1),
        height: Math.max(viewport.height, 1),
      });
      pages.push({ page: pageNumber, charStart: pageStart, charEnd: pageStart });
      if (pageNumber < document.numPages) docText += '\n';
      continue;
    }

    pageLayouts.push({ page: pageNumber, width: viewport.width, height: viewport.height });

    const content = await page.getTextContent();
    let dropped = 0;
    let firstDropped = '';

    for (const raw of content.items) {
      const read = readPiece(raw, viewport.width, viewport.height, tolerance);
      if (read.kind === 'ignore') continue;
      if (read.kind === 'dropped') {
        dropped += 1;
        if (firstDropped.length === 0) firstDropped = read.reason;
        continue;
      }

      const { piece } = read;
      if (docText.length > pageStart) docText += '\n';
      const charStart = docText.length;
      docText += piece.str;
      items.push({
        page: pageNumber,
        x: piece.x,
        y: piece.y,
        w: piece.w,
        h: piece.h,
        str: piece.str,
        charStart,
        charEnd: docText.length,
        fontSize: piece.fontSize,
        bold: piece.bold,
      });
    }

    if (dropped > 0) {
      warnings.push(
        `page ${pageNumber}: dropped ${dropped} text item(s) outside the page box (first: ${firstDropped})`,
      );
    }

    pages.push({ page: pageNumber, charStart: pageStart, charEnd: docText.length });
    if (pageNumber < document.numPages) docText += '\n';
  }

  // Annotated as `PaperLayout` so a drift from the anchor layer's type fails here.
  const layout: PaperLayout = { pageCount: document.numPages, pages: pageLayouts, items };

  return extractionResultSchema.parse({
    extractorVersion: EXTRACTOR_VERSION,
    docText,
    pages,
    layout,
    warnings,
  });
}

async function quietly(release: Promise<unknown> | undefined): Promise<void> {
  if (release === undefined) return;
  try {
    await release;
  } catch {
    // Releasing is best effort; the extraction result or error is already settled.
  }
}

/** Open a document with the injected handle, or the lazily loaded Node build. */
async function openDocument(bytes: Uint8Array, opts: ExtractOptions): Promise<PdfTextDocument> {
  const pdfjs = opts.pdfjs ?? (await loadDefaultPdfJs());
  const task = pdfjs.getDocument(pdfDocumentOptions(bytes));

  try {
    return await task.promise;
  } catch (error) {
    await quietly(task.destroy?.());
    throw new PdfExtractionError(
      'E_PDF_LOAD',
      `pdf.js could not open the document: ${messageOf(error)}`,
    );
  }
}

/**
 * Read a PDF's page count without assembling text (ARCHITECTURE section 13).
 *
 * The import queue calls this on a picked file's bytes before it creates a
 * source row, so an oversized document fails the job instead of importing and
 * failing later in the reader. Only the document is parsed: no page objects,
 * no text content.
 *
 * Contract: the caller's buffer stays usable after this returns. pdf.js
 * transfers `data.buffer` to its worker, detaching it, and the queue imports
 * the very same bytes next; so this opens a copy, never the caller's array.
 */
export async function countPdfPages(bytes: Uint8Array, opts: ExtractOptions = {}): Promise<number> {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    throw new PdfExtractionError('E_PDF_EMPTY', 'countPdfPages expects a non-empty Uint8Array');
  }

  // Keep the copy: pdf.js transfers `data.buffer` to its worker
  // (`sendWithPromise("GetDocRequest", docParams, [data.buffer])`), which
  // detaches the array it was given. The import queue needs these bytes whole.
  const data = bytes.slice();
  const document = await openDocument(data, opts);
  try {
    return document.numPages;
  } finally {
    await releasePdfDocument(document);
  }
}

/**
 * Extract `docText` and the text-layer layout from a PDF's bytes (ARCHITECTURE
 * section 5, steps 5-6). Non-fatal problems are returned in `warnings`; only an
 * unreadable document throws.
 */
export async function extractPaper(
  bytes: Uint8Array,
  opts: ExtractOptions = {},
): Promise<ExtractionResult> {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    throw new PdfExtractionError('E_PDF_EMPTY', 'extractPaper expects a non-empty Uint8Array');
  }

  const tolerance = Math.max(0, opts.boundsTolerance ?? DEFAULT_BOUNDS_TOLERANCE);
  const document = await openDocument(bytes, opts);

  try {
    return await readDocument(document, tolerance);
  } finally {
    await releasePdfDocument(document);
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
