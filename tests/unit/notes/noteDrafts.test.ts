import { describe, expect, it } from 'vitest';
import {
  NOTE_DRAFT_MAX_AGE_MS,
  classifyNoteDraft,
  clearNoteDraft,
  readNoteDraft,
  writeNoteDraft,
  type NoteDraft,
} from '../../../src/features/notes/noteDrafts';

/**
 * Regression for UI-02: a draft that was based on an older saved version must
 * never be offered over newer saved content, and a fresh draft must be offered.
 */

/** Minimal in-memory Storage, so the helpers can be tested without a browser. */
function fakeStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => {
      values.delete(key);
    },
    setItem: (key, value) => {
      values.set(key, value);
    },
  };
}

const NOW = Date.parse('2026-11-28T10:00:00.000Z');

function draft(overrides: Partial<NoteDraft> = {}): NoteDraft {
  return {
    title: 'Draft title',
    titleTouched: false,
    body: 'Draft body',
    baseUpdatedAt: '2026-11-27T10:00:00.000Z',
    writtenAt: '2026-11-27T10:01:00.000Z',
    ...overrides,
  };
}

describe('classifyNoteDraft', () => {
  const saved = {
    title: 'Saved title',
    body: 'Saved body',
    updatedAt: '2026-11-27T10:00:00.000Z',
  };

  it('offers a fresh draft written against the current saved version', () => {
    expect(classifyNoteDraft({ draft: draft(), saved, now: NOW })).toBe('offer');
  });

  it('discards a draft equal to the saved note', () => {
    const same = draft({
      title: saved.title,
      body: saved.body,
      writtenAt: '2026-11-27T10:01:00.000Z',
    });
    expect(classifyNoteDraft({ draft: same, saved, now: NOW })).toBe('discard');
  });

  it('drops a draft whose base is older than the saved note', () => {
    const stale = draft({ baseUpdatedAt: '2026-11-26T10:00:00.000Z' });
    expect(classifyNoteDraft({ draft: stale, saved, now: NOW })).toBe('discard-stale');
  });

  it('drops a draft when the saved note changed at all since its base', () => {
    const newer = { ...saved, updatedAt: '2026-11-28T09:00:00.000Z' };
    expect(classifyNoteDraft({ draft: draft(), saved: newer, now: NOW })).toBe('discard-stale');
  });

  it('expires an unclaimed draft after a week', () => {
    const old = draft({ writtenAt: new Date(NOW - NOTE_DRAFT_MAX_AGE_MS - 1).toISOString() });
    expect(classifyNoteDraft({ draft: old, saved, now: NOW })).toBe('discard-expired');
  });

  it('treats unreadable timestamps as stale rather than risking an overwrite', () => {
    const broken = draft({ writtenAt: 'not a date' });
    expect(classifyNoteDraft({ draft: broken, saved, now: NOW })).toBe('discard-stale');
  });
});

describe('local note drafts', () => {
  it('keeps a draft by note id across reads and removes it on clear', () => {
    const store = fakeStorage();
    const stored = draft();

    writeNoteDraft('note-1', stored, store);
    writeNoteDraft('note-2', draft({ body: 'Other' }), store);

    expect(readNoteDraft('note-1', store)).toEqual(stored);
    expect(readNoteDraft('note-2', store)?.body).toBe('Other');

    clearNoteDraft('note-1', store);
    expect(readNoteDraft('note-1', store)).toBeNull();
    expect(readNoteDraft('note-2', store)).not.toBeNull();
  });

  it('ignores an old-shape or corrupt draft instead of throwing', () => {
    const store = fakeStorage();
    store.setItem('researchSpace.noteDraft.note-1', '{"title":"t","body":"b"}');
    expect(readNoteDraft('note-1', store)).toBeNull();

    store.setItem('researchSpace.noteDraft.note-1', 'not json');
    expect(readNoteDraft('note-1', store)).toBeNull();
  });

  it('survives storage being unavailable', () => {
    expect(readNoteDraft('note-1', null)).toBeNull();
    expect(() => writeNoteDraft('note-1', draft(), null)).not.toThrow();
    expect(() => clearNoteDraft('note-1', null)).not.toThrow();
  });
});
