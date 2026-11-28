/**
 * Per-paper drafts for the reader's notes composer (TASKS UI-04).
 *
 * The composer creates a new note, so it has no saved version to compare
 * against; its draft is simply the text typed for one paper. It is kept under a
 * per-source key in `localStorage`, which means closing the margin, switching
 * papers, reloading or restarting all restore it when that paper's margin opens
 * again, and paper A never sees paper B's draft. Discard removes it explicitly.
 *
 * An unclaimed composer draft expires after 30 days so abandoned text does not
 * live forever. The helpers take the store and clock so the rule is unit-tested
 * without a browser.
 */

import { z } from 'zod';

export interface ReaderComposerDraft {
  title: string;
  body: string;
  /** ISO-8601 time of the last write. */
  updatedAt: string;
}

/** An unclaimed composer draft older than this is dropped. */
export const COMPOSER_DRAFT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const COMPOSER_DRAFT_PREFIX = 'researchSpace.readerComposerDraft.';

const draftSchema = z.object({
  title: z.string(),
  body: z.string(),
  updatedAt: z.string().min(1),
});

function defaultStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function draftKey(sourceId: string): string {
  return `${COMPOSER_DRAFT_PREFIX}${sourceId}`;
}

/** The stored draft for one paper, or null when absent, corrupt or expired. */
export function readReaderComposerDraft(
  sourceId: string,
  store: Storage | null = defaultStorage(),
  now: number = Date.now(),
): ReaderComposerDraft | null {
  if (store === null) return null;
  try {
    const raw = store.getItem(draftKey(sourceId));
    if (raw === null) return null;
    const value: unknown = JSON.parse(raw);
    const parsed = draftSchema.safeParse(value);
    if (!parsed.success) return null;
    const updatedAt = Date.parse(parsed.data.updatedAt);
    if (!Number.isFinite(updatedAt) || now - updatedAt > COMPOSER_DRAFT_MAX_AGE_MS) {
      clearReaderComposerDraft(sourceId, store);
      return null;
    }
    return parsed.data;
  } catch {
    return null;
  }
}

/**
 * Writes the draft, or removes the key when both fields are empty. A cleared
 * composer (after a save or Discard) must not leave an empty draft behind.
 */
export function writeReaderComposerDraft(
  sourceId: string,
  title: string,
  body: string,
  store: Storage | null = defaultStorage(),
  now: number = Date.now(),
): void {
  if (store === null) return;
  if (title.length === 0 && body.length === 0) {
    clearReaderComposerDraft(sourceId, store);
    return;
  }
  try {
    store.setItem(
      draftKey(sourceId),
      JSON.stringify({ title, body, updatedAt: new Date(now).toISOString() }),
    );
  } catch {
    // Storage is optional; the composer still works for this session.
  }
}

export function clearReaderComposerDraft(
  sourceId: string,
  store: Storage | null = defaultStorage(),
): void {
  if (store === null) return;
  try {
    store.removeItem(draftKey(sourceId));
  } catch {
    // Nothing to remove when storage is unavailable.
  }
}
