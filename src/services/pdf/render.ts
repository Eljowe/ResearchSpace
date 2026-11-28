/**
 * PDF rendering and text-layer helpers for the reader (M2-01).
 *
 * Browser-only sibling of `extract.ts`: `openDocument` returns a pdf.js
 * document handle for canvas rendering, `renderPageToCanvas` paints one page at
 * a viewport scale, and `buildTextLayerItems` maps pdf.js text content onto the
 * app's `LayoutItem` coordinate space (PDF points, top-left origin) so overlays
 * and future selection use the same geometry as extraction.
 *
 * No React. Render failures are `PdfRenderError` values with a stable code.
 */

import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/legacy/build/pdf.worker.mjs?url';
import type { LayoutItem } from '../../lib/anchor/types';
import { PDFJS_WASM_URL } from './assets';
import { pdfDocumentOptions } from './documentOptions';
import type { PdfJsHandle } from './extract';

export type PdfDocument = PDFDocumentProxy;

export type PdfRenderErrorCode = 'E_PDF_EMPTY' | 'E_PDF_LOAD' | 'E_PDF_RENDER' | 'E_PDF_TEXT';

export class PdfRenderError extends Error {
  readonly code: PdfRenderErrorCode;

  constructor(code: PdfRenderErrorCode, message: string) {
    super(message);
    this.name = 'PdfRenderError';
    this.code = code;
  }
}

export interface PageDims {
  width: number;
  height: number;
}

export interface RenderPageOptions {
  /** Backing-store multiplier; capped at 2 so a 4K display stays inside budget. */
  signal?: AbortSignal;
  pixelRatio?: number;
}

export interface RenderPageResult extends PageDims {
  cancelled: boolean;
}

type PdfJsModule = typeof import('pdfjs-dist/legacy/build/pdf.mjs');

let pdfjsModule: Promise<PdfJsModule> | undefined;

/**
 * Load the legacy pdf.js build once and point it at Vite's emitted worker.
 * The legacy build is the one the extraction worker already bundles, so both
 * paths exercise the same parser.
 */
function loadPdfJsModule(): Promise<PdfJsModule> {
  pdfjsModule ??= import('pdfjs-dist/legacy/build/pdf.mjs').then((module) => {
    module.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
    return module;
  });
  return pdfjsModule;
}

/**
 * The one member `PdfJsHandle` promises. `extract.ts` declares the handle
 * structurally so it does not depend on a build path, which means the module's
 * own type cannot be used as proof; this guard is the runtime check.
 */
export function isPdfJsHandle(value: unknown): value is PdfJsHandle {
  if (typeof value !== 'object' || value === null) return false;
  return typeof (value as { getDocument?: unknown }).getDocument === 'function';
}

/**
 * The pdf.js handle in `extract.ts`'s structural shape. Exposed so the reader
 * can run extraction against the same loaded module instead of letting
 * `extractPaper` try its Node-only lazy import in the browser.
 *
 * The guard runs once per document open, never per page, so the cost is a
 * single `typeof` in the load path.
 */
export async function loadPdfJsHandle(): Promise<PdfJsHandle> {
  const module: unknown = await loadPdfJsModule();
  if (!isPdfJsHandle(module)) {
    throw new PdfRenderError('E_PDF_LOAD', 'pdf.js module does not expose getDocument');
  }
  return module;
}

/** Open a document for rendering. The caller owns destruction (`releasePdfDocument`). */
export async function openDocument(bytes: Uint8Array): Promise<PdfDocument> {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
    throw new PdfRenderError('E_PDF_EMPTY', 'openDocument expects a non-empty Uint8Array');
  }

  const pdfjs = await loadPdfJsModule();
  try {
    return await pdfjs.getDocument(
      // The reader is the path a paper reaches first: decoders on, eval and the
      // PDF's own JavaScript off (GHSA-hq66-cqwq-w95j).
      pdfDocumentOptions(bytes, { wasmUrl: PDFJS_WASM_URL }),
    ).promise;
  } catch (error) {
    throw new PdfRenderError(
      'E_PDF_LOAD',
      `pdf.js could not open the document: ${messageOf(error)}`,
    );
  }
}

async function getPage(doc: PdfDocument, pageNumber: number): Promise<PDFPageProxy> {
  if (!Number.isInteger(pageNumber) || pageNumber < 1) {
    throw new PdfRenderError('E_PDF_RENDER', `page number ${pageNumber} is not positive`);
  }
  if (pageNumber > doc.numPages) {
    throw new PdfRenderError('E_PDF_RENDER', `page ${pageNumber} is outside 1..${doc.numPages}`);
  }

  try {
    return await doc.getPage(pageNumber);
  } catch (error) {
    throw new PdfRenderError(
      'E_PDF_RENDER',
      `page ${pageNumber} could not be loaded: ${messageOf(error)}`,
    );
  }
}

/** Page size in PDF points at scale 1. */
export async function pageDims(doc: PdfDocument, pageNumber: number): Promise<PageDims> {
  const page = await getPage(doc, pageNumber);
  const viewport = page.getViewport({ scale: 1 });
  return { width: viewport.width, height: viewport.height };
}

function clampPixelRatio(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 1;
  return Math.min(2, Math.max(1, value));
}

/**
 * Read `aborted` through a call so control-flow narrowing from an earlier
 * check cannot make the later check look like a constant comparison; the
 * signal may abort while the render promise is pending.
 */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * One render at a time per canvas.
 *
 * pdf.js refuses a second `render()` while the previous task on that canvas is
 * still settling ("Cannot use the same canvas during multiple render()
 * operations"), and a rapid zoom starts the next render before the cancelled
 * one has finished tearing down. Calls queue in order; a rejected render must
 * not poison the next one.
 */
const canvasQueues = new WeakMap<HTMLCanvasElement, Promise<unknown>>();

function enqueueCanvasRender<T>(canvas: HTMLCanvasElement, work: () => Promise<T>): Promise<T> {
  const previous = canvasQueues.get(canvas) ?? Promise.resolve();
  const next = previous.then(work, work);
  // Keep the stored chain settled so a failed render is neither an unhandled
  // rejection nor a block for the next one.
  canvasQueues.set(
    canvas,
    next.then(undefined, () => undefined),
  );
  return next;
}

/**
 * Render one page into a canvas.
 *
 * The canvas backing store is sized from `scale * pixelRatio`; CSS size is the
 * caller's responsibility (the page box is `widthPt * scale`). Resolves with the
 * page's CSS size, or `cancelled: true` when the signal aborted mid-render.
 */
export function renderPageToCanvas(
  doc: PdfDocument,
  pageNumber: number,
  canvas: HTMLCanvasElement,
  scale: number,
  opts: RenderPageOptions = {},
): Promise<RenderPageResult> {
  if (!Number.isFinite(scale) || scale <= 0) {
    return Promise.reject(
      new PdfRenderError('E_PDF_RENDER', `viewport scale ${scale} is not positive`),
    );
  }

  return enqueueCanvasRender(canvas, () =>
    renderPageOnCanvas(doc, pageNumber, canvas, scale, opts),
  );
}

async function renderPageOnCanvas(
  doc: PdfDocument,
  pageNumber: number,
  canvas: HTMLCanvasElement,
  scale: number,
  opts: RenderPageOptions,
): Promise<RenderPageResult> {
  const page = await getPage(doc, pageNumber);
  const pixelRatio = clampPixelRatio(opts.pixelRatio ?? 1);
  const viewport = page.getViewport({ scale: scale * pixelRatio });
  const cssWidth = viewport.width / pixelRatio;
  const cssHeight = viewport.height / pixelRatio;

  // Do not resize the canvas once this render is cancelled. Sizing the backing
  // store clears it, and a cancelled render must leave the previous frame (or
  // the next queued render) alone.
  if (isAborted(opts.signal)) {
    return { width: cssWidth, height: cssHeight, cancelled: true };
  }

  canvas.width = Math.max(1, Math.ceil(viewport.width));
  canvas.height = Math.max(1, Math.ceil(viewport.height));

  // pdf.js 6 defaults `canvas` to `canvasContext.canvas`, so a context is
  // required even when the canvas itself is passed (5 accepted the pair).
  const canvasContext = canvas.getContext('2d');
  if (canvasContext === null) {
    throw new PdfRenderError('E_PDF_RENDER', 'the page canvas has no 2D context');
  }

  const task = page.render({ canvas, canvasContext, viewport });
  const onAbort = (): void => {
    task.cancel();
  };
  opts.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    await task.promise;
    return { width: cssWidth, height: cssHeight, cancelled: false };
  } catch (error) {
    if (isAborted(opts.signal)) {
      return { width: cssWidth, height: cssHeight, cancelled: true };
    }
    throw new PdfRenderError(
      'E_PDF_RENDER',
      `page ${pageNumber} could not be rendered: ${messageOf(error)}`,
    );
  } finally {
    opts.signal?.removeEventListener('abort', onAbort);
  }
}

interface RawTextItem {
  str: string;
  transform: number[];
  width: number;
  fontName: string;
}

function isRawTextItem(value: unknown): value is RawTextItem {
  if (typeof value !== 'object' || value === null) return false;
  const item = value as { str?: unknown; transform?: unknown; width?: unknown; fontName?: unknown };
  return (
    typeof item.str === 'string' &&
    item.str.length > 0 &&
    Array.isArray(item.transform) &&
    item.transform.length >= 6
  );
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

interface Matrix {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
}

function readMatrix(values: readonly number[]): Matrix | null {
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

const BOLD_RE = /bold/i;

/**
 * The page's text runs as `LayoutItem`s in PDF points with a top-left origin.
 *
 * `charStart`/`charEnd` are page-local offsets assembled with the same newline
 * rule as extraction; they exist so the text layer is a genuine `LayoutItem`
 * consumer, not so they can be compared across pages.
 */
export async function buildTextLayerItems(
  doc: PdfDocument,
  pageNumber: number,
): Promise<LayoutItem[]> {
  const page = await getPage(doc, pageNumber);
  const viewport = page.getViewport({ scale: 1 });

  let content: Awaited<ReturnType<PDFPageProxy['getTextContent']>>;
  try {
    content = await page.getTextContent();
  } catch (error) {
    throw new PdfRenderError(
      'E_PDF_TEXT',
      `page ${pageNumber} text could not be read: ${messageOf(error)}`,
    );
  }

  const items: LayoutItem[] = [];
  let cursor = 0;

  for (const raw of content.items) {
    if (!isRawTextItem(raw)) continue;

    const matrix = readMatrix(raw.transform);
    if (matrix === null) continue;

    const fontSize = Math.hypot(matrix.a, matrix.b) || Math.hypot(matrix.c, matrix.d);
    if (!(fontSize > 0)) continue;

    if (cursor > 0) cursor += 1;
    const charStart = cursor;
    const charEnd = charStart + raw.str.length;
    cursor = charEnd;

    items.push({
      page: pageNumber,
      x: matrix.e,
      y: viewport.height - matrix.f - fontSize,
      w: Number.isFinite(raw.width) && raw.width > 0 ? raw.width : 0,
      h: fontSize,
      str: raw.str,
      charStart,
      charEnd,
      fontSize,
      bold: typeof raw.fontName === 'string' && BOLD_RE.test(raw.fontName),
    });
  }

  return items;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
