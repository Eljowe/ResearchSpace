/**
 * Bitmap -> PDF point conversion (M8-03). A4-ish page, 300 DPI.
 */

import { describe, expect, it } from 'vitest';
import {
  bitmapBoxToPdf,
  estimateFontSize,
  FONT_SIZE_FROM_LINE_HEIGHT,
  scaleForDpi,
} from '../../../../src/lib/ocr/coords';

const PAGE = { width: 612, height: 792 };
const SCALE = 300 / 72;

describe('scaleForDpi', () => {
  it.each([72, 150, 300, 600])('converts %i DPI to pixels per point', (dpi) => {
    expect(scaleForDpi(dpi)).toBeCloseTo(dpi / 72, 10);
  });

  it.each([0, -1, -300, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects the non-positive/non-finite DPI %s',
    (dpi) => {
      expect(() => scaleForDpi(dpi)).toThrow(RangeError);
    },
  );
});

describe('bitmapBoxToPdf', () => {
  it('divides each edge by the raster scale and keeps the top-left origin', () => {
    const box = bitmapBoxToPdf({ x: 72, y: 72, w: 144, h: 72 }, PAGE, SCALE);
    expect(box.x).toBeCloseTo(72 / SCALE, 10);
    expect(box.y).toBeCloseTo(72 / SCALE, 10);
    expect(box.w).toBeCloseTo(144 / SCALE, 10);
    expect(box.h).toBeCloseTo(72 / SCALE, 10);
  });

  it('clamps a box that starts outside the page to the page edge', () => {
    const box = bitmapBoxToPdf({ x: -20, y: -10, w: 100, h: 50 }, PAGE, SCALE);
    expect(box.x).toBe(0);
    expect(box.y).toBe(0);
    expect(box.w).toBeCloseTo(80 / SCALE, 10);
    expect(box.h).toBeCloseTo(40 / SCALE, 10);
  });

  it('clamps a box that runs past the page edge', () => {
    const box = bitmapBoxToPdf(
      { x: 3000, y: 4000, w: 400, h: 400 },
      { width: 600, height: 700 },
      SCALE,
    );
    expect(box.x).toBe(600);
    expect(box.y).toBe(700);
    expect(box.w).toBe(0);
    expect(box.h).toBe(0);
  });

  it('clamps a partly off-page box to the visible part', () => {
    const box = bitmapBoxToPdf({ x: 2400, y: 3200, w: 400, h: 200 }, PAGE, SCALE);
    expect(box.x).toBeCloseTo(2400 / SCALE, 10);
    expect(box.y).toBeCloseTo(3200 / SCALE, 10);
    expect(box.x + box.w).toBeCloseTo(PAGE.width, 10);
    expect(box.y + box.h).toBeCloseTo(PAGE.height, 10);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects the non-positive/non-finite scale %s',
    (scale) => {
      expect(() => bitmapBoxToPdf({ x: 0, y: 0, w: 1, h: 1 }, PAGE, scale)).toThrow(RangeError);
    },
  );

  it('rejects non-finite box geometry', () => {
    expect(() => bitmapBoxToPdf({ x: Number.NaN, y: 0, w: 1, h: 1 }, PAGE, SCALE)).toThrow(
      RangeError,
    );
  });
});

describe('estimateFontSize', () => {
  it('converts line height to points and applies the approximate ratio', () => {
    const size = estimateFontSize({ x: 0, y: 0, w: 100, h: 72 }, SCALE);
    expect(size).toBeCloseTo((72 / SCALE) * FONT_SIZE_FROM_LINE_HEIGHT, 10);
  });

  it('never returns a non-positive font size', () => {
    expect(estimateFontSize({ x: 0, y: 0, w: 1, h: 0 }, SCALE)).toBeGreaterThan(0);
  });
});
