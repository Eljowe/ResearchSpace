import { describe, expect, it } from 'vitest';
import {
  NOTE_DRAFT_MAX_AGE_MS,
  clearReaderNoteDraft,
  hasReaderNoteDraft,
  readReaderNoteDraft,
  writeReaderNoteDraft,
} from '../../../src/features/reader/readerNoteDraft';

/**
 * Regression for a save that failed while the margin editor was unmounted: the
 * typed text used to vanish with the editor. A draft is now kept per note,
 * restored on reopen, and cleared only by a successful save.
 */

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

describe('reader note drafts', () => {
  it('keeps one draft per note and restores it', () => {
    const store = fakeStorage();
    writeReaderNoteDraft('note-1', 'Title A', 'Body A', store, NOW);
    writeReaderNoteDraft('note-2', '', 'Body B', store, NOW);

    expect(readReaderNoteDraft('note-1', store, NOW)).toMatchObject({
      title: 'Title A',
      body: 'Body A',
    });
    expect(readReaderNoteDraft('note-2', store, NOW)?.body).toBe('Body B');
    expect(readReaderNoteDraft('note-3', store, NOW)).toBeNull();
  });

  it('removes the key when the editor is emptied', () => {
    const store = fakeStorage();
    writeReaderNoteDraft('note-1', 'Title', 'Body', store, NOW);
    writeReaderNoteDraft('note-1', '', '', store, NOW);
    expect(readReaderNoteDraft('note-1', store, NOW)).toBeNull();
  });

  it('drops a draft older than the limit', () => {
    const store = fakeStorage();
    writeReaderNoteDraft('note-1', '', 'Old body', store, NOW - NOTE_DRAFT_MAX_AGE_MS - 1);
    expect(readReaderNoteDraft('note-1', store, NOW)).toBeNull();
  });

  it('reports a retained draft so a reopened row can flag it', () => {
    const store = fakeStorage();
    expect(hasReaderNoteDraft('note-1', store, NOW)).toBe(false);
    writeReaderNoteDraft('note-1', '', 'Body', store, NOW);
    expect(hasReaderNoteDraft('note-1', store, NOW)).toBe(true);
  });

  it('discards explicitly and tolerates unavailable or corrupt storage', () => {
    const store = fakeStorage();
    writeReaderNoteDraft('note-1', '', 'Body', store, NOW);
    clearReaderNoteDraft('note-1', store);
    expect(readReaderNoteDraft('note-1', store, NOW)).toBeNull();

    store.setItem('researchSpace.readerNoteDraft.note-9', 'not json');
    expect(readReaderNoteDraft('note-9', store, NOW)).toBeNull();
    expect(readReaderNoteDraft('note-1', null, NOW)).toBeNull();
    expect(() => writeReaderNoteDraft('note-1', '', 'B', null, NOW)).not.toThrow();
  });
});
