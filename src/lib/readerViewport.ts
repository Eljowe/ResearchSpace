/**
 * Reader viewport math: fit scales, page windowing and scroll memory.
 *
 * Pure and synchronous so the virtualised viewer's geometry can be tested
 * without a DOM. All page geometry is in PDF points; scales are unitless and
 * clamped to the reader's 50-400% range.
 */

import { z } from 'zod';

export const MIN_READER_SCALE = 0.5;
export const MAX_READER_SCALE = 4;
export const DEFAULT_OVERSCAN = 1;

/** Clamp a zoom factor to 0.5..4.0; non-finite input falls back to 100%. */
export function clampScale(scale: number): number {
  if (!Number.isFinite(scale)) return 1;
  return Math.min(MAX_READER_SCALE, Math.max(MIN_READER_SCALE, scale));
}

/**
 * Scale that makes a page exactly fill the available width.
 *
 * `padding` is the total horizontal chrome (both sides) in CSS pixels.
 * Degenerate geometry is resolved deterministically: an unusable page width
 * means 100%, and no usable width means the minimum zoom.
 */
export function fitWidthScale(pageWidth: number, containerWidth: number, padding = 0): number {
  if (!Number.isFinite(pageWidth) || pageWidth <= 0) return 1;
  const available = containerWidth - padding;
  if (!Number.isFinite(available) || available <= 0) return MIN_READER_SCALE;
  return clampScale(available / pageWidth);
}

/**
 * Scale that fits the whole page in the viewport on both axes.
 *
 * `padding` is applied to both axes. The smaller of the two ratios wins.
 */
export function fitPageScale(
  pageWidth: number,
  pageHeight: number,
  containerWidth: number,
  containerHeight: number,
  padding = 0,
): number {
  if (!Number.isFinite(pageWidth) || pageWidth <= 0) return 1;
  if (!Number.isFinite(pageHeight) || pageHeight <= 0) return 1;

  const availableWidth = containerWidth - padding;
  const availableHeight = containerHeight - padding;
  if (!Number.isFinite(availableWidth) || !Number.isFinite(availableHeight)) {
    return MIN_READER_SCALE;
  }
  if (availableWidth <= 0 || availableHeight <= 0) return MIN_READER_SCALE;

  return clampScale(Math.min(availableWidth / pageWidth, availableHeight / pageHeight));
}

export interface VisiblePageRangeInput {
  scrollTop: number;
  viewportHeight: number;
  /** Page tops in CSS pixels, ascending, one per page. */
  pageTops: readonly number[];
  /** Page heights in CSS pixels, one per page. */
  pageHeights: readonly number[];
  /** Extra pages rendered on each side of the visible window. */
  overscan?: number;
}

/**
 * A contiguous page window. `first`/`last` are 1-based and inclusive; an empty
 * document is represented by `first > last`.
 */
export interface PageWindow {
  first: number;
  last: number;
}

function nonNegative(value: number, fallback = 0): number {
  return Number.isFinite(value) ? Math.max(0, value) : fallback;
}

/**
 * Pages intersecting the viewport, expanded by `overscan` on both sides.
 *
 * A zero-height page still counts as visible when its anchor lies inside the
 * viewport, so a first-pass estimate of 0 cannot blank the window. When the
 * viewport sits past the last page, the nearest page is retained instead of
 * returning an empty window.
 */
export function visiblePageRange(input: VisiblePageRangeInput): PageWindow {
  const count = Math.min(input.pageTops.length, input.pageHeights.length);
  if (count === 0) return { first: 1, last: 0 };

  const top = nonNegative(input.scrollTop);
  const bottom = top + nonNegative(input.viewportHeight);

  let firstVisible = -1;
  let lastVisible = -1;

  for (let index = 0; index < count; index += 1) {
    const pageTop = input.pageTops[index] ?? 0;
    const pageBottom = pageTop + nonNegative(input.pageHeights[index] ?? 0);
    if (pageBottom >= top && pageTop <= bottom) {
      if (firstVisible === -1) firstVisible = index;
      lastVisible = index;
    }
  }

  if (firstVisible === -1) {
    // The viewport is in a gap or beyond both ends: keep the last page whose
    // top is at or above the viewport, or the first page when scrolled above it.
    let nearest = 0;
    for (let index = 0; index < count; index += 1) {
      if ((input.pageTops[index] ?? 0) <= top) nearest = index;
      else break;
    }
    firstVisible = nearest;
    lastVisible = nearest;
  }

  const overscanValue = input.overscan ?? DEFAULT_OVERSCAN;
  const overscan = Math.max(0, Math.floor(Number.isFinite(overscanValue) ? overscanValue : 0));

  return {
    first: Math.max(0, firstVisible - overscan) + 1,
    last: Math.min(count - 1, lastVisible + overscan) + 1,
  };
}

/**
 * Top offset of a 1-based page, clamped into the available range. Empty input
 * yields 0 so callers can position a placeholder before pages are measured.
 */
export function topForPage(page: number, pageTops: readonly number[]): number {
  if (pageTops.length === 0) return 0;
  const requested = Number.isFinite(page) ? Math.floor(page) : 1;
  const index = Math.min(pageTops.length - 1, Math.max(0, requested - 1));
  return pageTops[index] ?? 0;
}

/**
 * 1-based page whose top is at or above `scrollTop`; the first page when the
 * viewport is above all pages, or the last page when it is below them.
 */
export function pageAtScrollTop(scrollTop: number, pageTops: readonly number[]): number {
  if (pageTops.length === 0) return 1;
  const top = Number.isFinite(scrollTop) ? scrollTop : 0;
  let index = 0;
  for (let candidate = 0; candidate < pageTops.length; candidate += 1) {
    if ((pageTops[candidate] ?? 0) <= top) index = candidate;
    else break;
  }
  return index + 1;
}

export interface SettledScrollInput {
  /** Offset currently held in state. */
  previous: number;
  /** Offset just read from the scroll container. */
  next: number;
  viewportHeight: number;
  pageTops: readonly number[];
  pageHeights: readonly number[];
  overscan?: number;
}

/**
 * The offset worth storing after a scroll event: `next` only when it moves the
 * mounted page window or the page indicator, otherwise `previous`.
 *
 * The viewer derives its window and page indicator from this state, so an
 * unchanged window means an unchanged render; returning the old offset lets
 * React bail out instead of re-rendering every page slot per scroll pixel.
 */
export function settledScrollTop(input: SettledScrollInput): number {
  const previous = Number.isFinite(input.previous) ? input.previous : 0;
  const next = Number.isFinite(input.next) ? input.next : 0;
  if (previous === next) return previous;

  const geometry = {
    viewportHeight: input.viewportHeight,
    pageTops: input.pageTops,
    pageHeights: input.pageHeights,
    overscan: input.overscan,
  };
  const before = visiblePageRange({ ...geometry, scrollTop: previous });
  const after = visiblePageRange({ ...geometry, scrollTop: next });
  if (before.first !== after.first || before.last !== after.last) return next;

  if (pageAtScrollTop(previous, input.pageTops) !== pageAtScrollTop(next, input.pageTops)) {
    return next;
  }
  return previous;
}

/** Cumulative page tops from measured heights and a constant gap between pages. */
export function pageTopOffsets(pageHeights: readonly number[], gap = 0): number[] {
  const safeGap = nonNegative(gap);
  const tops: number[] = [];
  let cursor = 0;

  for (const height of pageHeights) {
    tops.push(cursor);
    cursor += nonNegative(height) + safeGap;
  }

  return tops;
}

export interface RectToViewportInput {
  scale: number;
  /** CSS y offset of the page's top inside the scroll container. */
  pageOriginY: number;
}

export interface ViewportRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface PageRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Place a PDF-point rect (top-left origin) in viewport CSS pixels.
 *
 * `pageOriginY` is the page's own top in the scroll container; `left` is
 * relative to the page, because an overlay is positioned inside the page box.
 */
export function rectToViewport(rect: PageRect, input: RectToViewportInput): ViewportRect {
  const scale = Number.isFinite(input.scale) && input.scale > 0 ? input.scale : 1;
  const originY = Number.isFinite(input.pageOriginY) ? input.pageOriginY : 0;

  return {
    left: rect.x * scale,
    top: originY + rect.y * scale,
    width: rect.w * scale,
    height: rect.h * scale,
  };
}

/** Persisted reader position: the page, zoom and pixel offset to restore. */
export interface ReaderScrollMemory {
  page: number;
  scale: number;
  scrollTop: number;
}

const SCROLL_MEMORY_VERSION = 1;

const scrollMemorySchema = z
  .object({
    version: z.literal(SCROLL_MEMORY_VERSION),
    page: z.number().int().min(1),
    scale: z.number().finite().min(MIN_READER_SCALE).max(MAX_READER_SCALE),
    scrollTop: z.number().finite().min(0),
  })
  .strict();

/** Serialise scroll memory with a version tag so old layouts are rejected. */
export function encodeScrollMemory(memory: ReaderScrollMemory): string {
  return JSON.stringify({
    version: SCROLL_MEMORY_VERSION,
    page: Math.max(1, Math.floor(memory.page)),
    scale: clampScale(memory.scale),
    scrollTop: Math.max(0, memory.scrollTop),
  });
}

/**
 * Parse persisted scroll memory. Returns null for a missing, malformed or
 * out-of-range value; callers fall back to their own defaults.
 */
export function decodeScrollMemory(raw: string | null | undefined): ReaderScrollMemory | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  const result = scrollMemorySchema.safeParse(parsed);
  if (!result.success) return null;

  return {
    page: result.data.page,
    scale: result.data.scale,
    scrollTop: result.data.scrollTop,
  };
}
