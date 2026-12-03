/**
 * Per-note drafts for the reader's inline margin editor.
 *
 * The editor saves through `updateNote`, but a save can fail (a vanished note, a
 * validation error, a full disk) and the editor's host can unmount at any time:
 * closing the margin, pressing Escape, hiding it with the toolbar toggle or
 * switching papers all take the textarea away. Losing the text there is silent,
 * so the typed title and body are kept under a per-note key in `localStorage`
 * until a save succeeds. Reopening that note restores the draft, shows the
 * unsaved state and retries it; a successful save clears it.
 *
 * The helpers take the store and clock so the rules are unit-tested without a
 * browser.
 */

import { z } from 'zod';

export interface ReaderNoteDraft {
  title: string;
  body: string;
  /** ISO-8601 time of the last write. */
  updatedAt: string;
}

/** A draft older than this is dropped rather than restored. */
export const NOTE_DRAFT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const NOTE_DRAFT_PREFIX = 'researchSpace.readerNoteDraft.';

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

function draftKey(noteId: string): string {
  return `${NOTE_DRAFT_PREFIX}${noteId}`;
}

/** The stored draft for one note, or null when absent, corrupt or expired. */
export function readReaderNoteDraft(
  noteId: string,
  store: Storage | null = defaultStorage(),
  now: number = Date.now(),
): ReaderNoteDraft | null {
  if (store === null) return null;
  try {
    const raw = store.getItem(draftKey(noteId));
    if (raw === null) return null;
    const value: unknown = JSON.parse(raw);
    const parsed = draftSchema.safeParse(value);
    if (!parsed.success) return null;
    const updatedAt = Date.parse(parsed.data.updatedAt);
    if (!Number.isFinite(updatedAt) || now - updatedAt > NOTE_DRAFT_MAX_AGE_MS) {
      clearReaderNoteDraft(noteId, store);
      return null;
    }
    return parsed.data;
  } catch {
    return null;
  }
}

/** Writes the draft, or removes the key when both fields are empty. */
export function writeReaderNoteDraft(
  noteId: string,
  title: string,
  body: string,
  store: Storage | null = defaultStorage(),
  now: number = Date.now(),
): void {
  if (store === null) return;
  if (title.length === 0 && body.length === 0) {
    clearReaderNoteDraft(noteId, store);
    return;
  }
  try {
    store.setItem(
      draftKey(noteId),
      JSON.stringify({ title, body, updatedAt: new Date(now).toISOString() }),
    );
  } catch {
    // Storage is optional; the editor still works for this session.
  }
}

export function clearReaderNoteDraft(
  noteId: string,
  store: Storage | null = defaultStorage(),
): void {
  if (store === null) return;
  try {
    store.removeItem(draftKey(noteId));
  } catch {
    // Nothing to remove when storage is unavailable.
  }
}

/** Whether this note has a draft an earlier save did not take. */
export function hasReaderNoteDraft(
  noteId: string,
  store: Storage | null = defaultStorage(),
  now: number = Date.now(),
): boolean {
  return readReaderNoteDraft(noteId, store, now) !== null;
}
