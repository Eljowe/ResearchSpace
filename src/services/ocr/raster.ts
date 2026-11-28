/**
 * Page rasterisation for OCR (M8-03).
 *
 * The only DOM-bound step in the OCR path: open the PDF with the injected
 * pdf.js handle, render one page at a DPI into a 2D canvas, and copy the pixels
 * into a plain `OcrBitmap`. `OffscreenCanvas` is preferred so the step can run
 * in a worker; a detached `document.createElement('canvas')` is the fallback in
 * an older webview. The copy is deliberate: `ImageData` may keep its backing
 * store tied to the canvas, and the engine hands the buffer to a worker.
 *
 * Everything is behind `RasteriserFactory` so the recognition pipeline can be
 * tested without a canvas or a PDF. The document is opened once per factory and
 * released by `dispose`.
 *
 * No React.
 */

import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import { scaleForDpi } from '../../lib/ocr/coords';
import type { OcrBitmap } from '../../lib/ocr/types';
import { pdfDocumentOptions } from '../pdf/documentOptions';
import type { PdfJsHandle } from '../pdf/extract';
import { releasePdfDocument } from '../pdf/lifecycle';
import { OcrError } from './errors';

/** 300 DPI is tesseract's comfort zone for body text and keeps A4 near 8.7 Mpx. */
export const DEFAULT_OCR_DPI = 300;

export interface RasterSource {
  readonly bytes: Uint8Array;
  readonly pdfjs: PdfJsHandle;
}

export interface RasterOptions {
  readonly dpi: number;
  readonly signal?: AbortSignal;
}

/** One page at a time; the caller disposes the document through this handle. */
export interface PageRasteriser {
  render(pageNumber: number, options: RasterOptions): Promise<OcrBitmap>;
  dispose(): Promise<void>;
}

/**
 * Injectable factory: production uses `createPdfRasteriser`, tests return a
 * fake that never touches pdf.js or a canvas.
 */
export type RasteriserFactory = (source: RasterSource) => Promise<PageRasteriser>;

/** A render failure that names the page it happened on. */
export class OcrRasterError extends Error {
  readonly code = 'E_OCR_RENDER' as const;
  readonly page: number;

  constructor(page: number, message: string, options?: { cause?: unknown }) {
    super(`page ${page}: ${message}`, options);
    this.name = 'OcrRasterError';
    this.page = page;
  }
}

type RenderParams = Parameters<PDFPageProxy['render']>[0];
type SurfaceContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

interface Surface {
  readonly context: SurfaceContext;
  readonly params: (viewport: RenderParams['viewport']) => RenderParams;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function aborted(pageNumber: number): OcrError {
  return new OcrError('E_OCR_ABORTED', `page ${pageNumber}: OCR rendering was aborted`);
}

/**
 * `OffscreenCanvas` where available; otherwise a detached DOM canvas. Both give
 * a 2D context with `getImageData`. pdf.js takes the context explicitly when the
 * canvas is offscreen (its `canvas` parameter is DOM-only).
 */
function createSurface(pageNumber: number, width: number, height: number): Surface {
  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d');
    if (context === null) {
      throw new OcrRasterError(pageNumber, 'could not obtain a 2D canvas context');
    }
    return {
      context,
      params: (viewport) => ({
        canvas: null,
        // pdf.js draws through the 2D API; both context types implement it, but
        // its published type names only the DOM one.
        canvasContext: context as unknown as CanvasRenderingContext2D,
        viewport,
      }),
    };
  }

  if (typeof document === 'undefined') {
    throw new OcrRasterError(pageNumber, 'no canvas implementation is available');
  }

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (context === null) {
    throw new OcrRasterError(pageNumber, 'could not obtain a 2D canvas context');
  }
  return { context, params: (viewport) => ({ canvas, canvasContext: context, viewport }) };
}

async function renderPage(
  documentProxy: PDFDocumentProxy,
  pageNumber: number,
  options: RasterOptions,
): Promise<OcrBitmap> {
  if (!Number.isInteger(pageNumber) || pageNumber < 1) {
    throw new RangeError(`pageNumber must be a positive integer, got ${pageNumber}`);
  }
  const scale = scaleForDpi(options.dpi);

  let page: PDFPageProxy;
  try {
    page = await documentProxy.getPage(pageNumber);
  } catch (error) {
    throw new OcrRasterError(pageNumber, `could not be loaded: ${messageOf(error)}`, {
      cause: error,
    });
  }
  if (isAborted(options.signal)) throw aborted(pageNumber);

  const viewport = page.getViewport({ scale });
  const width = Math.max(1, Math.ceil(viewport.width));
  const height = Math.max(1, Math.ceil(viewport.height));
  const surface = createSurface(pageNumber, width, height);

  const task = page.render(surface.params(viewport));
  const onAbort = (): void => task.cancel();
  options.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    await task.promise;
  } catch (error) {
    if (isAborted(options.signal)) throw aborted(pageNumber);
    throw new OcrRasterError(pageNumber, `could not be rendered: ${messageOf(error)}`, {
      cause: error,
    });
  } finally {
    options.signal?.removeEventListener('abort', onAbort);
  }

  const image = surface.context.getImageData(0, 0, width, height);
  return {
    width: image.width,
    height: image.height,
    // A plain copy: ImageData may outlive the canvas and must not alias it.
    rgba: new Uint8ClampedArray(image.data),
  };
}

async function quietly(release: Promise<unknown> | undefined): Promise<void> {
  if (release === undefined) return;
  try {
    await release;
  } catch {
    // Releasing is best effort; the caller's result or error is already settled.
  }
}

/**
 * Open the document once and return a rasteriser for its pages. `dispose`
 * releases the pdf.js document; call it in a `finally`.
 */
export async function createPdfRasteriser(source: RasterSource): Promise<PageRasteriser> {
  // pdf.js transfers the buffer to its worker, which detaches it. The reader
  // keeps one byte array for the session and runs OCR more than once, so the
  // rasteriser must never consume the caller's view.
  const task = source.pdfjs.getDocument(pdfDocumentOptions(source.bytes.slice()));

  let documentProxy: PDFDocumentProxy;
  try {
    // The structural `PdfJsHandle` deliberately hides the concrete pdf.js
    // module type; the page renderer is the one consumer that needs it.
    documentProxy = (await task.promise) as unknown as PDFDocumentProxy;
  } catch (error) {
    await quietly(task.destroy?.());
    throw new OcrError(
      'E_OCR_RECOGNIZE',
      `pdf.js could not open the document for OCR: ${messageOf(error)}`,
      { cause: error },
    );
  }

  let disposed = false;
  return {
    render(pageNumber, options) {
      if (disposed) {
        return Promise.reject(
          new OcrError('E_OCR_DISPOSED', 'the OCR rasteriser has been disposed'),
        );
      }
      return renderPage(documentProxy, pageNumber, options);
    },

    async dispose() {
      if (disposed) return;
      disposed = true;
      await releasePdfDocument(documentProxy);
    },
  };
}
