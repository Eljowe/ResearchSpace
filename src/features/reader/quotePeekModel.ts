/**
 * Claim hover-peek timing and placement (UX section 6).
 *
 * Pure and synchronous so the popover's flip decision can be unit-tested
 * without a DOM. Rectangles are viewport CSS pixels; `top` in the result is in
 * the same coordinate space as the input rectangles.
 */

/** Pointer must rest this long before the peek opens. */
export const PEEK_DELAY_MS = 150;
/** Grace after the pointer leaves the claim before the peek closes. */
export const PEEK_GRACE_MS = 200;

/** Estimated popover height; used only to decide which side has room. */
const PEEK_HEIGHT_ESTIMATE = 132;
/** Gap between the claim row and the popover. */
const PEEK_GAP = 6;
/** Used when the caller cannot measure the pane (e.g. server rendering). */
const DEFAULT_PANE_HEIGHT = 720;

export interface PeekRect {
  top: number;
  bottom: number;
  height: number;
}

export type PeekSide = 'above' | 'below';

export interface PeekPlacementInput {
  /** Rect of the claim that spawned the peek. */
  anchorRect: PeekRect;
  /** Full row box; the popover must not cover it. */
  claimRowRect: PeekRect;
  /** Width of the brief pane, for margin clamping. */
  paneWidth: number;
  /** Minimum distance from every pane edge. */
  margin: number;
  /** Pane height; omitted callers get a fixed estimate. */
  paneHeight?: number;
}

export interface PeekPlacement {
  side: PeekSide;
  /** Popover top edge. */
  top: number;
}

function finite(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

/**
 * True once the pointer has rested long enough and the peek has not been
 * dismissed. Negative or non-finite dwell times never open it.
 */
export function shouldShowPeek(hoverMs: number, dismissed: boolean): boolean {
  return !dismissed && Number.isFinite(hoverMs) && hoverMs >= PEEK_DELAY_MS;
}

/**
 * Place the peek above or below the claim row, flipping when the preferred
 * side has no room. It is always kept `margin` away from the pane's top edge;
 * the bottom edge flips rather than clamping because a clamped popover would
 * cover the row that spawned it.
 */
export function peekPlacement(input: PeekPlacementInput): PeekPlacement {
  const safeMargin = Math.max(0, Math.min(finite(input.margin, 0), finite(input.paneWidth, 0) / 2));
  const paneHeight = Math.max(
    safeMargin * 2,
    finite(input.paneHeight ?? DEFAULT_PANE_HEIGHT, DEFAULT_PANE_HEIGHT),
  );

  const rowTop = Math.min(finite(input.anchorRect.top, 0), finite(input.claimRowRect.top, 0));
  const rowBottom = Math.max(
    finite(input.anchorRect.bottom, 0),
    finite(input.claimRowRect.bottom, 0),
  );

  const belowTop = rowBottom + PEEK_GAP;
  const aboveTop = rowTop - PEEK_GAP - PEEK_HEIGHT_ESTIMATE;

  const roomBelow = paneHeight - safeMargin - belowTop;
  const roomAbove = rowTop - safeMargin;
  const fitsBelow = roomBelow >= 0;
  const fitsAbove = roomAbove >= 0;

  let side: PeekSide;
  if (fitsBelow && !fitsAbove) side = 'below';
  else if (fitsAbove && !fitsBelow) side = 'above';
  else side = roomBelow >= roomAbove ? 'below' : 'above';

  return {
    side,
    top: side === 'below' ? belowTop : Math.max(safeMargin, aboveTop),
  };
}
