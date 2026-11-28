/**
 * Local drafts for the note editor (TASKS UI-02).
 *
 * An unsaved edit is written here on every keystroke, so a crash, a reload or a
 * window close never loses it. Drafts live in `localStorage` (not
 * `sessionStorage`) so they survive a restart, keyed by note id.
 *
 * A draft records the `updatedAt` of the saved note it was based on. If the
 * saved note has moved on since then - a second window, another session, a
 * restore - the draft is stale and is dropped instead of offered: restoring it
 * would silently overwrite newer saved text with an older copy. Drafts also
 * expire after a week so abandoned ones do not accumulate. The decision itself
 * is pure and unit-tested; only the four storage helpers touch the browser.
 */

import { z } from 'zod';

/** The unsaved state kept for one note, so a reload recovers it. */
export interface NoteDraft {
  title: string;
  titleTouched: boolean;
  body: string;
  /** The saved note's `updatedAt` when this draft was written. */
  baseUpdatedAt: string;
  /** ISO-8601 time of the last draft write. */
  writtenAt: string;
}

const draftSchema = z.object({
  title: z.string(),
  titleTouched: z.boolean(),
  body: z.string(),
  baseUpdatedAt: z.string().min(1),
  writtenAt: z.string().min(1),
});

/** An unclaimed draft older than this is dropped rather than offered. */
export const NOTE_DRAFT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const DRAFT_PREFIX = 'researchSpace.noteDraft.';

export type NoteDraftDecision = 'offer' | 'discard' | 'discard-stale' | 'discard-expired';

export interface NoteDraftDecisionInput {
  draft: NoteDraft;
  saved: { title: string; body: string; updatedAt: string };
  /** Current time in ms, injected so the rule is testable. */
  now: number;
}

/**
 * What to do with a stored draft against the note as saved now.
 *
 * - `discard`: the draft equals the saved note (a save landed after the write).
 * - `discard-stale`: the note changed after the draft's base, or a timestamp is
 *   unreadable, so restoring could overwrite newer content.
 * - `discard-expired`: nothing claimed it for over a week.
 * - `offer`: safe to show the Restore draft banner.
 */
export function classifyNoteDraft({
  draft,
  saved,
  now,
}: NoteDraftDecisionInput): NoteDraftDecision {
  if (draft.title === saved.title && draft.body === saved.body) return 'discard';

  const writtenAt = Date.parse(draft.writtenAt);
  const baseAt = Date.parse(draft.baseUpdatedAt);
  const savedAt = Date.parse(saved.updatedAt);
  if (!Number.isFinite(writtenAt) || !Number.isFinite(baseAt) || !Number.isFinite(savedAt)) {
    return 'discard-stale';
  }

  // Any change to the stored note since the draft's base means the saved copy
  // is newer than the draft; a draft is never offered over it.
  if (savedAt !== baseAt) return 'discard-stale';
  if (now - writtenAt > NOTE_DRAFT_MAX_AGE_MS) return 'discard-expired';
  return 'offer';
}

function defaultStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function draftKey(id: string): string {
  return `${DRAFT_PREFIX}${id}`;
}

export function readNoteDraft(
  id: string,
  store: Storage | null = defaultStorage(),
): NoteDraft | null {
  if (store === null) return null;
  try {
    const raw = store.getItem(draftKey(id));
    if (raw === null) return null;
    const value: unknown = JSON.parse(raw);
    const parsed = draftSchema.safeParse(value);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function writeNoteDraft(
  id: string,
  draft: NoteDraft,
  store: Storage | null = defaultStorage(),
): void {
  if (store === null) return;
  try {
    store.setItem(draftKey(id), JSON.stringify(draft));
  } catch {
    // Storage is optional; autosave and the error state still work.
  }
}

export function clearNoteDraft(id: string, store: Storage | null = defaultStorage()): void {
  if (store === null) return;
  try {
    store.removeItem(draftKey(id));
  } catch {
    // Nothing to remove when storage is unavailable.
  }
}
