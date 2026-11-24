/**
 * The brief pane's horizontal split: how much room the summary block (the
 * head: provenance, coverage, TL;DR) takes above the claim lists.
 *
 * Only one height is stored, and its absence means "natural": a reader who
 * never drags sees exactly the head the content needs. Once the user drags, the
 * stored height is the choice and the clamped height is what this pane can
 * afford. A shrinking window reduces the head without overwriting the choice,
 * so the claim list keeps its minimum and the head grows back with the window.
 * This mirrors `briefSplit.ts`, whose grounding split follows the same contract;
 * the two modules stay self-contained so neither owns the other's constants.
 */

import { z } from 'zod';

export const BRIEF_HEAD_SPLIT_STORAGE_KEY = 'researchSpace.reader.briefHeadSplit.v1';

/** Smallest the summary block becomes in a normal pane. */
export const BRIEF_HEAD_MIN = 96;
/**
 * The summary's absolute floor when the pane is too short to afford both
 * minimums. The clamp runs on render from the measured pane height, so the
 * stored choice survives a small window and returns with a larger one.
 */
export const BRIEF_HEAD_FLOOR = 72;
/** Smallest the claim lists can become. */
export const BRIEF_CLAIMS_MIN_HEIGHT = 160;
/** A stored value beyond this is treated as malformed, not as a huge pane. */
export const BRIEF_HEAD_MAX_HEIGHT = 1200;
/** The horizontal separator's own height (`.resize-handle`). */
export const BRIEF_SPLIT_HANDLE_HEIGHT = 8;

export interface BriefHeadRange {
  min: number;
  max: number;
}

/**
 * The summary heights a pane of `paneInnerHeight` px can offer.
 *
 * The maximum leaves the handle and the claim list's floor. The minimum is
 * `BRIEF_HEAD_MIN`, lowered only part-way when the pane is too short: it never
 * goes under the absolute floor. A non-positive height (first paint, a hidden
 * pane) returns the static range so a stored height survives a reload until the
 * observer reports a real size.
 */
export function briefHeadRange(paneInnerHeight: number): BriefHeadRange {
  if (!Number.isFinite(paneInnerHeight) || paneInnerHeight <= 0) {
    return { min: BRIEF_HEAD_MIN, max: BRIEF_HEAD_MAX_HEIGHT };
  }

  const available = Math.floor(
    paneInnerHeight - BRIEF_SPLIT_HANDLE_HEIGHT - BRIEF_CLAIMS_MIN_HEIGHT,
  );
  const min = Math.min(BRIEF_HEAD_MIN, Math.max(BRIEF_HEAD_FLOOR, available));
  return {
    min,
    max: Math.max(min, Math.min(BRIEF_HEAD_MAX_HEIGHT, available)),
  };
}

/** The stored height, rounded and confined to what this pane can offer. */
export function clampBriefHeadHeight(value: number, paneInnerHeight: number): number {
  const { min, max } = briefHeadRange(paneInnerHeight);
  const candidate = Number.isFinite(value) ? Math.round(value) : BRIEF_HEAD_MIN;
  return Math.min(max, Math.max(min, candidate));
}

/**
 * The persisted summary height, or null when storage is absent, malformed or
 * outside the static range. Null means "natural height", so a fresh reader is
 * unchanged until it drags; an out-of-range payload falls back instead of being
 * repaired silently, because it is a sign of a corrupt key.
 */
export function readBriefHeadSplit(): number | null {
  try {
    const raw = window.localStorage.getItem(BRIEF_HEAD_SPLIT_STORAGE_KEY);
    if (raw === null) return null;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }

    const result = storedBriefHeadSplitSchema.safeParse(parsed);
    return result.success ? result.data.head : null;
  } catch {
    return null;
  }
}

/** Persist on commit only; a locked-down storage must not break the reader. */
export function writeBriefHeadSplit(height: number): void {
  try {
    const head = Math.min(BRIEF_HEAD_MAX_HEIGHT, Math.max(BRIEF_HEAD_FLOOR, Math.round(height)));
    window.localStorage.setItem(BRIEF_HEAD_SPLIT_STORAGE_KEY, JSON.stringify({ head }));
  } catch {
    // Persistence is optional; this session keeps its split.
  }
}

const storedBriefHeadSplitSchema = z.object({
  head: z.number().int().min(BRIEF_HEAD_FLOOR).max(BRIEF_HEAD_MAX_HEIGHT),
});
