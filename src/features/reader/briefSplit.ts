/**
 * The brief pane's vertical split: how much room the Grounding block takes
 * under the claims list in the stub brief.
 *
 * Only the grounding height is stored. The claims region is the flexible
 * remainder, so one number describes the whole split. Like the rail split, the
 * stored height is the user's choice and the clamped height is what a particular
 * pane can afford: a shrinking window reduces the grounding block without
 * overwriting the choice, so the claims list never falls under its minimum and
 * the block grows back with the window.
 */

import { z } from 'zod';

export const BRIEF_SPLIT_STORAGE_KEY = 'researchSpace.reader.briefSplit.v1';

/** Smallest the Grounding block can become in a normal pane. */
export const GROUNDING_MIN_HEIGHT = 160;
/**
 * The block's absolute floor when the pane is too short to afford both
 * minimums. A short window keeps the block's selected quote readable and lets
 * the claims list scroll; the measure itself is reported by the ResizeObserver,
 * so the clamp runs on render rather than overwriting the stored choice.
 */
export const GROUNDING_FLOOR_HEIGHT = 120;
/** Smallest the claims region can become. */
export const CLAIMS_MIN_HEIGHT = 160;
/** Height a fresh brief gives the Grounding block. */
export const GROUNDING_DEFAULT_HEIGHT = 300;
/** A stored value beyond this is treated as malformed, not as a huge pane. */
export const GROUNDING_MAX_HEIGHT = 1200;
/** The horizontal separator's own height (`.resize-handle`). */
export const BRIEF_SPLIT_HANDLE_HEIGHT = 8;

export interface GroundingHeightRange {
  min: number;
  max: number;
}

/**
 * The grounding heights a brief region of `briefInnerHeight` px can offer.
 *
 * `briefInnerHeight` is the pane below its fixed `.brief__head`, measured by the
 * reader. The maximum leaves the handle and the claims list's floor. The minimum
 * is the grounding floor, lowered only part-way when the pane is too short: it
 * never goes under the absolute floor. A non-positive height (first paint, a
 * hidden pane) returns the static range so a stored height survives a reload
 * until the observer reports a real size.
 */
export function groundingHeightRange(briefInnerHeight: number): GroundingHeightRange {
  if (!Number.isFinite(briefInnerHeight) || briefInnerHeight <= 0) {
    return { min: GROUNDING_MIN_HEIGHT, max: GROUNDING_MAX_HEIGHT };
  }

  const available = Math.floor(briefInnerHeight - BRIEF_SPLIT_HANDLE_HEIGHT - CLAIMS_MIN_HEIGHT);
  const min = Math.min(GROUNDING_MIN_HEIGHT, Math.max(GROUNDING_FLOOR_HEIGHT, available));
  return {
    min,
    max: Math.max(min, Math.min(GROUNDING_MAX_HEIGHT, available)),
  };
}

/** The stored height, rounded and confined to what this pane can offer. */
export function clampGroundingHeight(value: number, briefInnerHeight: number): number {
  const { min, max } = groundingHeightRange(briefInnerHeight);
  const candidate = Number.isFinite(value) ? Math.round(value) : GROUNDING_DEFAULT_HEIGHT;
  return Math.min(max, Math.max(min, candidate));
}

/**
 * The persisted height, or the default when storage is absent, malformed or
 * outside the static range. The pane's own height is not available here, so the
 * dynamic clamp happens on render; an out-of-range stored value is a sign of a
 * corrupt payload and falls back instead of being repaired silently.
 */
export function readBriefSplit(): number {
  try {
    const raw = window.localStorage.getItem(BRIEF_SPLIT_STORAGE_KEY);
    if (raw === null) return GROUNDING_DEFAULT_HEIGHT;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return GROUNDING_DEFAULT_HEIGHT;
    }

    const result = storedBriefSplitSchema.safeParse(parsed);
    return result.success ? result.data.grounding : GROUNDING_DEFAULT_HEIGHT;
  } catch {
    return GROUNDING_DEFAULT_HEIGHT;
  }
}

/** Persist on commit only; a locked-down storage must not break the reader. */
export function writeBriefSplit(height: number): void {
  try {
    window.localStorage.setItem(
      BRIEF_SPLIT_STORAGE_KEY,
      JSON.stringify({ grounding: Math.round(height) }),
    );
  } catch {
    // Persistence is optional; this session keeps its split.
  }
}

const storedBriefSplitSchema = z.object({
  grounding: z.number().int().min(GROUNDING_FLOOR_HEIGHT).max(GROUNDING_MAX_HEIGHT),
});
