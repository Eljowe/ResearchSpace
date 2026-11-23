/**
 * Bitmap-pixel to PDF-point conversion for OCR geometry (M8-03).
 *
 * The OCR engine reports every box in bitmap pixels with a top-left origin
 * (`src/lib/ocr/types.ts`). The anchor layer's `LayoutItem`s are PDF points
 * (1/72 inch) with a top-left origin, which is what `rectsForRange` expects:
 * the reader only scales them by the viewport scale. Both origins point the
 * same way, so the conversion is a division by the raster scale; the explicit
 * parameter is what makes the raster DPI impossible to forget.
 *
 * Clamping is deliberate. tesseract can place a word box a pixel or two past
 * the bitmap edge, and a page rendered at 300 DPI occasionally rounds one
 * pixel over. A box clipped at the page edge still paints the right line;
 * rejecting it would lose the word. Structurally invalid boxes (non-finite
 * numbers) and a non-positive scale are programming errors and throw.
 */

import type { OcrBox } from './types';

/** A page box in PDF points, top-left origin. */
export interface PageSizePt {
  readonly width: number;
  readonly height: number;
}

/**
 * Fraction of a line box's height used as its font size. tesseract's line box
 * includes ascender and descender, so this is only an approximation; it feeds
 * section detection's heading heuristic, never geometry or anchoring.
 */
export const FONT_SIZE_FROM_LINE_HEIGHT = 0.75;

/** `LayoutItem.fontSize` must stay positive; a degenerate box uses this. */
const MIN_FONT_SIZE_PT = 0.1;

function assertFinite(value: number, name: string): void {
  if (!Number.isFinite(value)) {
    throw new RangeError(`${name} must be a finite number, got ${String(value)}`);
  }
}

function assertScale(pixelsPerPoint: number): void {
  assertFinite(pixelsPerPoint, 'pixelsPerPoint');
  if (!(pixelsPerPoint > 0)) {
    throw new RangeError(`pixelsPerPoint must be positive, got ${pixelsPerPoint}`);
  }
}

function assertPage(page: PageSizePt): void {
  assertFinite(page.width, 'page.width');
  assertFinite(page.height, 'page.height');
  if (!(page.width > 0) || !(page.height > 0)) {
    throw new RangeError(`page must have a positive size, got ${page.width} x ${page.height}`);
  }
}

function clamp(value: number, low: number, high: number): number {
  if (value < low) return low;
  if (value > high) return high;
  return value;
}

/**
 * The raster scale: bitmap pixels per PDF point. 300 DPI is 300/72, not 300.
 */
export function scaleForDpi(dpi: number): number {
  assertFinite(dpi, 'dpi');
  if (!(dpi > 0)) throw new RangeError(`dpi must be positive, got ${dpi}`);
  return dpi / 72;
}

/**
 * Convert one bitmap box to PDF points, clamping every edge to the page box.
 * A box wholly outside the page becomes a zero-size box on the nearest edge.
 */
export function bitmapBoxToPdf(box: OcrBox, page: PageSizePt, pixelsPerPoint: number): OcrBox {
  assertScale(pixelsPerPoint);
  assertPage(page);
  assertFinite(box.x, 'box.x');
  assertFinite(box.y, 'box.y');
  assertFinite(box.w, 'box.w');
  assertFinite(box.h, 'box.h');

  const width = Math.max(0, box.w);
  const height = Math.max(0, box.h);
  const left = clamp(box.x / pixelsPerPoint, 0, page.width);
  const top = clamp(box.y / pixelsPerPoint, 0, page.height);
  const right = clamp((box.x + width) / pixelsPerPoint, 0, page.width);
  const bottom = clamp((box.y + height) / pixelsPerPoint, 0, page.height);

  return {
    x: left,
    y: top,
    w: Math.max(0, right - left),
    h: Math.max(0, bottom - top),
  };
}

/**
 * Approximate font size in points from a line box's pixel height. Only the
 * section detector's heading heuristic reads this; do not use it for geometry.
 */
export function estimateFontSize(box: OcrBox, pixelsPerPoint: number): number {
  assertScale(pixelsPerPoint);
  assertFinite(box.h, 'box.h');
  const lineHeightPt = Math.max(0, box.h) / pixelsPerPoint;
  return Math.max(MIN_FONT_SIZE_PT, lineHeightPt * FONT_SIZE_FROM_LINE_HEIGHT);
}
