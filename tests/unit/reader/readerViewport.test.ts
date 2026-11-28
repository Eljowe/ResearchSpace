import { describe, expect, it } from 'vitest';
import {
  MAX_READER_SCALE,
  MIN_READER_SCALE,
  clampScale,
  fitPageScale,
  fitWidthScale,
  pageAtScrollTop,
  pageTopOffsets,
  rectToViewport,
  settledScrollTop,
  topForPage,
  visiblePageRange,
} from '../../../src/lib/readerViewport';

const TOPS = [0, 800, 1600, 2400] as const;
const HEIGHTS = [800, 800, 800, 800] as const;

describe('clampScale', () => {
  it.each([
    [0.2, MIN_READER_SCALE],
    [0.5, 0.5],
    [1.25, 1.25],
    [4, 4],
    [9, 4],
    [Number.NaN, 1],
    [Number.POSITIVE_INFINITY, 1],
  ])('clamps %s to %s', (input, expected) => {
    expect(clampScale(input)).toBe(expected);
  });

  it('exposes the documented bounds', () => {
    expect(MIN_READER_SCALE).toBe(0.5);
    expect(MAX_READER_SCALE).toBe(4);
  });
});

describe('fitWidthScale', () => {
  it.each([
    [600, 1000, 40, 1.6],
    [300, 2000, 0, 4],
    [1200, 400, 0, 0.5],
    [600, 1000, 0, 1.6666666666666667],
  ])('page %s px in %s px with %s padding -> %s', (page, container, padding, expected) => {
    expect(fitWidthScale(page, container, padding)).toBeCloseTo(expected, 6);
  });

  it('falls back to 100% for a non-positive page width', () => {
    expect(fitWidthScale(0, 900, 20)).toBe(1);
    expect(fitWidthScale(-10, 900, 20)).toBe(1);
  });

  it('falls back to the minimum zoom when no width remains', () => {
    expect(fitWidthScale(600, 20, 40)).toBe(MIN_READER_SCALE);
    expect(fitWidthScale(600, Number.NaN, 0)).toBe(MIN_READER_SCALE);
  });
});

describe('fitPageScale', () => {
  it('uses the smaller of the two ratios', () => {
    expect(fitPageScale(600, 800, 900, 700, 20)).toBeCloseTo(0.85, 6);
    expect(fitPageScale(600, 800, 1000, 900, 0)).toBeCloseTo(1.125, 6);
  });

  it('returns 100% for an unusable page box', () => {
    expect(fitPageScale(0, 800, 900, 700, 0)).toBe(1);
    expect(fitPageScale(600, 0, 900, 700, 0)).toBe(1);
  });

  it('returns the minimum when the container has no room', () => {
    expect(fitPageScale(600, 800, 20, 700, 40)).toBe(MIN_READER_SCALE);
  });
});

describe('visiblePageRange', () => {
  it('adds one page of overscan by default', () => {
    expect(
      visiblePageRange({ scrollTop: 0, viewportHeight: 600, pageTops: TOPS, pageHeights: HEIGHTS }),
    ).toEqual({ first: 1, last: 2 });
  });

  it('returns the contiguous window intersecting the viewport', () => {
    expect(
      visiblePageRange({
        scrollTop: 1500,
        viewportHeight: 600,
        pageTops: TOPS,
        pageHeights: HEIGHTS,
        overscan: 0,
      }),
    ).toEqual({ first: 2, last: 3 });
  });

  it('expands both sides by the requested overscan', () => {
    expect(
      visiblePageRange({
        scrollTop: 1500,
        viewportHeight: 600,
        pageTops: TOPS,
        pageHeights: HEIGHTS,
        overscan: 1,
      }),
    ).toEqual({ first: 1, last: 4 });
  });

  it('keeps the last page when scrolled past the end', () => {
    expect(
      visiblePageRange({
        scrollTop: 10000,
        viewportHeight: 600,
        pageTops: TOPS,
        pageHeights: HEIGHTS,
        overscan: 1,
      }),
    ).toEqual({ first: 3, last: 4 });
  });

  it('clamps negative scroll to the top', () => {
    expect(
      visiblePageRange({
        scrollTop: -100,
        viewportHeight: 300,
        pageTops: TOPS,
        pageHeights: HEIGHTS,
        overscan: 1,
      }),
    ).toEqual({ first: 1, last: 2 });
  });

  it('returns an empty window for an empty document', () => {
    expect(
      visiblePageRange({ scrollTop: 0, viewportHeight: 500, pageTops: [], pageHeights: [] }),
    ).toEqual({ first: 1, last: 0 });
  });

  it('treats negative overscan as zero', () => {
    expect(
      visiblePageRange({
        scrollTop: 0,
        viewportHeight: 600,
        pageTops: TOPS,
        pageHeights: HEIGHTS,
        overscan: -4,
      }),
    ).toEqual({ first: 1, last: 1 });
  });

  it('handles a zero-height viewport at a page boundary', () => {
    expect(
      visiblePageRange({
        scrollTop: 0,
        viewportHeight: 0,
        pageTops: TOPS,
        pageHeights: HEIGHTS,
        overscan: 0,
      }),
    ).toEqual({ first: 1, last: 1 });
  });

  it('counts a zero-height page at the viewport top as visible', () => {
    expect(
      visiblePageRange({
        scrollTop: 100,
        viewportHeight: 0,
        pageTops: [0, 100],
        pageHeights: [0, 100],
        overscan: 0,
      }),
    ).toEqual({ first: 2, last: 2 });
  });

  it('uses the shorter of tops and heights', () => {
    expect(
      visiblePageRange({
        scrollTop: 900,
        viewportHeight: 100,
        pageTops: [0, 800, 1600],
        pageHeights: [800],
        overscan: 0,
      }),
    ).toEqual({ first: 1, last: 1 });
  });
});

describe('settledScrollTop', () => {
  const GEOMETRY = { viewportHeight: 600, pageTops: TOPS, pageHeights: HEIGHTS, overscan: 1 };

  it.each([
    // [previous, next, expected, why]
    [0, 0, 0, 'identical offset'],
    [0, 50, 0, 'same window and indicator stay unmounted'],
    [0, 700, 700, 'next page enters the window'],
    [700, 750, 700, 'still the same window'],
    [790, 810, 810, 'page indicator crosses into page 2'],
    [5000, 9000, 5000, 'both offsets at the last page, same window'],
    [Number.NaN, 900, 900, 'a malformed previous offset is treated as 0'],
    [-100, -50, -100, 'a negative offset is only compared, never clamped'],
  ])('previous %s, next %s -> %s (%s)', (previous, next, expected) => {
    expect(settledScrollTop({ ...GEOMETRY, previous, next })).toBe(expected);
  });

  it('stores nothing when the document has no pages', () => {
    expect(
      settledScrollTop({
        previous: 120,
        next: 300,
        viewportHeight: 600,
        pageTops: [],
        pageHeights: [],
      }),
    ).toBe(120);
  });

  it('compares with the same overscan the window is rendered with', () => {
    expect(
      settledScrollTop({
        previous: 0,
        next: 700,
        viewportHeight: 600,
        pageTops: TOPS,
        pageHeights: HEIGHTS,
        overscan: 0,
      }),
    ).toBe(700);
  });

  it('treats a non-finite next offset as the top', () => {
    expect(settledScrollTop({ ...GEOMETRY, previous: 640, next: Number.NaN })).toBe(0);
  });
});

describe('topForPage', () => {
  it.each([
    [1, 0],
    [2, 800],
    [3, 1600],
    [0, 0],
    [99, 2400],
  ])('page %s -> %s', (page, expected) => {
    expect(topForPage(page, TOPS)).toBe(expected);
  });

  it('returns 0 for an empty page list', () => {
    expect(topForPage(3, [])).toBe(0);
  });
});

describe('pageAtScrollTop', () => {
  it.each([
    [0, 1],
    [799, 1],
    [800, 2],
    [5000, 4],
    [Number.NaN, 1],
  ])('offset %s -> page %s', (offset, expected) => {
    expect(pageAtScrollTop(offset, TOPS)).toBe(expected);
  });

  it('returns page 1 for an empty page list', () => {
    expect(pageAtScrollTop(0, [])).toBe(1);
  });
});

describe('pageTopOffsets', () => {
  it('stacks heights with the gap between pages', () => {
    expect(pageTopOffsets([800, 600], 12)).toEqual([0, 812]);
  });

  it('clamps a negative gap to zero and ignores negative heights', () => {
    expect(pageTopOffsets([800, -20], -12)).toEqual([0, 800]);
  });

  it('returns an empty array for no pages', () => {
    expect(pageTopOffsets([])).toEqual([]);
  });
});

describe('rectToViewport', () => {
  it('scales a rect and offsets it by the page origin', () => {
    expect(
      rectToViewport({ x: 100, y: 200, w: 50, h: 20 }, { scale: 1.5, pageOriginY: 300 }),
    ).toEqual({ left: 150, top: 600, width: 75, height: 30 });
  });

  it('is the identity at 100% with no page offset', () => {
    expect(rectToViewport({ x: 12, y: 34, w: 56, h: 78 }, { scale: 1, pageOriginY: 0 })).toEqual({
      left: 12,
      top: 34,
      width: 56,
      height: 78,
    });
  });

  it('halves at 50% and keeps the origin additive', () => {
    expect(
      rectToViewport({ x: 100, y: 200, w: 40, h: 20 }, { scale: 0.5, pageOriginY: 40 }),
    ).toEqual({ left: 50, top: 140, width: 20, height: 10 });
  });

  it('keeps a zero-size rect at its scaled position', () => {
    expect(rectToViewport({ x: 10, y: 20, w: 0, h: 0 }, { scale: 2, pageOriginY: 10 })).toEqual({
      left: 20,
      top: 50,
      width: 0,
      height: 0,
    });
  });

  it('falls back to scale 1 and origin 0 for degenerate inputs', () => {
    expect(
      rectToViewport({ x: 5, y: 6, w: 7, h: 8 }, { scale: Number.NaN, pageOriginY: Number.NaN }),
    ).toEqual({ left: 5, top: 6, width: 7, height: 8 });
  });
});
