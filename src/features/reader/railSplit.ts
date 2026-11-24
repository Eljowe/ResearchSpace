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

export const RAIL_SPLIT_STORAGE_KEY = 'researchSpace.reader.railSplit.v2';
/**
 * The key that held the height before the drag direction was fixed. Its value
 * was produced by the inverted drag, so it is abandoned rather than migrated;
 * `writeRailSplit` drops it once the new key is in use.
 */
export const LEGACY_RAIL_SPLIT_STORAGE_KEY = 'researchSpace.reader.railSplit.v1';

/** Smallest the annotation inspector can become in a normal rail. */
export const ANNOTATIONS_MIN_HEIGHT = 200;
/**
 * The inspector's absolute floor when the rail is too short to afford both
 * minimums. A full-mode 1100x480 window leaves the rail 378 px tall (measured:
 * 41.5 px head, 72.8 px footer, 8 px handle); the reserves below leave 130 px
 * for the panel there, which is above this floor, so the footer keeps its whole
 * box at the shortest supported full-mode window.
 */
export const ANNOTATIONS_FLOOR_HEIGHT = 100;
/** Smallest the section list can become. */
export const SECTIONS_MIN_HEIGHT = 120;
/** Height a fresh reader gives the annotation inspector. */
export const ANNOTATIONS_DEFAULT_HEIGHT = 340;
/** A stored value beyond this is treated as malformed, not as a huge pane. */
export const ANNOTATIONS_MAX_HEIGHT = 1200;

/**
 * The rail's fixed chrome: the head and the footer. The CSS box is not measured
 * for the split; these constants mirror `.reader-rail__head` (12 + 8 px padding
 * plus the title line and its 8 px margin) and a footer that can wrap onto three
 * short lines at the 180 px rail minimum. At 1100x480 the head measures about
 * 41.5 px and the footer about 72.8 px, so the reserves leave a few pixels of
 * slack at the shortest full-mode rail instead of oversubscribing it.
 */
export const RAIL_HEAD_HEIGHT = 44;
export const RAIL_FOOTER_HEIGHT = 76;
/** The horizontal separator's own height (`.resize-handle`). */
export const RAIL_SPLIT_HANDLE_HEIGHT = 8;

export interface AnnotationsHeightRange {
  min: number;
  max: number;
}

/**
 * The annotation heights a rail of `railInnerHeight` px can offer.
 *
 * The maximum leaves the head, the footer, the handle and the section list's
 * floor. The minimum is the annotation floor, lowered only part-way when the
 * rail is too short: at a 420 px rail the panel takes the 172 px that is left,
 * and a rail too short for that keeps this floor instead of giving any more
 * ground. A non-positive height (first paint, a hidden rail) returns the static
 * range so a stored height survives a reload until the observer reports a real
 * size.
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
    // The v1 value came from the inverted drag and would restore the wrong
    // split; once a v2 choice exists there is no reason to keep it.
    window.localStorage.removeItem(LEGACY_RAIL_SPLIT_STORAGE_KEY);
  } catch {
    // Persistence is optional; this session keeps its split.
  }
}

const storedRailSplitSchema = z.object({
  annotations: z.number().int().min(ANNOTATIONS_FLOOR_HEIGHT).max(ANNOTATIONS_MAX_HEIGHT),
});
