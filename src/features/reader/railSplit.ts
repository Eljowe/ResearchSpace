/**
 * The rail's vertical split: how much room the inline annotation inspector
 * takes under the section list in `full` mode.
 *
 * Only the annotation height is stored. The sections list is the flexible
 * remainder, so one number describes the whole split. Like the pane widths in
 * `paneLayout`, the stored height is the user's choice and the clamped height
 * is what a particular window can afford: a shrinking window reduces the
 * annotation panel without overwriting the choice, so the section list never
 * falls under its minimum and the panel grows back with the window.
 */

import { z } from 'zod';

export const RAIL_SPLIT_STORAGE_KEY = 'researchSpace.reader.railSplit.v1';

/** Smallest the annotation inspector can become. */
export const ANNOTATIONS_MIN_HEIGHT = 160;
/**
 * The inspector's absolute floor when the rail is too short to afford both
 * minimums. The window minimum (640x480) still leaves a full-mode rail around
 * 420-438 px tall; at 420 px, 160 + 140 plus the chrome does not fit, so the
 * annotation panel gives room back instead of clipping the footer.
 */
export const ANNOTATIONS_FLOOR_HEIGHT = 96;
/** Smallest the section list can become. */
export const SECTIONS_MIN_HEIGHT = 140;
/** Height a fresh reader gives the annotation inspector. */
export const ANNOTATIONS_DEFAULT_HEIGHT = 280;
/** A stored value beyond this is treated as malformed, not as a huge pane. */
export const ANNOTATIONS_MAX_HEIGHT = 1200;

/**
 * The rail's fixed chrome: the head and the footer. The CSS box is not measured
 * for the split; these constants mirror `.reader-rail__head` (12 + 8 px padding
 * plus the title line and its 8 px margin) and a footer that can wrap onto four
 * short lines at the 180 px rail minimum. They are deliberately a little
 * generous so the section list keeps its floor even when the footer wraps.
 */
export const RAIL_HEAD_HEIGHT = 48;
export const RAIL_FOOTER_HEIGHT = 80;
/** The horizontal separator's own height (`.resize-handle`). */
export const RAIL_SPLIT_HANDLE_HEIGHT = 5;

export interface AnnotationsHeightRange {
  min: number;
  max: number;
}

/**
 * The annotation heights a rail of `railInnerHeight` px can offer.
 *
 * The maximum leaves the head, the footer, the handle and the section list's
 * floor. The minimum is the annotation floor, lowered only when the rail cannot
 * afford both floors: at a 420 px rail the annotation panel takes the 147 px
 * that is left instead of pushing the footer out of the rail. A non-positive
 * height (first paint, a hidden rail) returns the static range so a stored
 * height survives a reload until the observer reports a real size.
 */
export function annotationsHeightRange(railInnerHeight: number): AnnotationsHeightRange {
  if (!Number.isFinite(railInnerHeight) || railInnerHeight <= 0) {
    return { min: ANNOTATIONS_MIN_HEIGHT, max: ANNOTATIONS_MAX_HEIGHT };
  }

  const available = Math.floor(
    railInnerHeight -
      RAIL_HEAD_HEIGHT -
      RAIL_FOOTER_HEIGHT -
      RAIL_SPLIT_HANDLE_HEIGHT -
      SECTIONS_MIN_HEIGHT,
  );
  const min = Math.min(ANNOTATIONS_MIN_HEIGHT, Math.max(ANNOTATIONS_FLOOR_HEIGHT, available));
  return {
    min,
    max: Math.max(min, Math.min(ANNOTATIONS_MAX_HEIGHT, available)),
  };
}

/** The stored height, rounded and confined to what this rail can offer. */
export function clampAnnotationsHeight(value: number, railInnerHeight: number): number {
  const { min, max } = annotationsHeightRange(railInnerHeight);
  const candidate = Number.isFinite(value) ? Math.round(value) : ANNOTATIONS_DEFAULT_HEIGHT;
  return Math.min(max, Math.max(min, candidate));
}

/**
 * The persisted height, or the default when storage is absent, malformed or
 * outside the static range. The rail's own height is not available here, so the
 * dynamic clamp happens on render; an out-of-range stored value is a sign of a
 * corrupt payload and falls back instead of being repaired silently.
 */
export function readRailSplit(): number {
  try {
    const raw = window.localStorage.getItem(RAIL_SPLIT_STORAGE_KEY);
    if (raw === null) return ANNOTATIONS_DEFAULT_HEIGHT;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return ANNOTATIONS_DEFAULT_HEIGHT;
    }

    const result = storedRailSplitSchema.safeParse(parsed);
    return result.success ? result.data.annotations : ANNOTATIONS_DEFAULT_HEIGHT;
  } catch {
    return ANNOTATIONS_DEFAULT_HEIGHT;
  }
}

/** Persist on commit only; a locked-down storage must not break the reader. */
export function writeRailSplit(height: number): void {
  try {
    window.localStorage.setItem(
      RAIL_SPLIT_STORAGE_KEY,
      JSON.stringify({ annotations: Math.round(height) }),
    );
  } catch {
    // Persistence is optional; this session keeps its split.
  }
}

const storedRailSplitSchema = z.object({
  annotations: z.number().int().min(ANNOTATIONS_FLOOR_HEIGHT).max(ANNOTATIONS_MAX_HEIGHT),
});
