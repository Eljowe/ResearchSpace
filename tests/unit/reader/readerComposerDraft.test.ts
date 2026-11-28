import { describe, expect, it } from 'vitest';
import {
  COMPOSER_DRAFT_MAX_AGE_MS,
  clearReaderComposerDraft,
  readReaderComposerDraft,
  writeReaderComposerDraft,
} from '../../../src/features/reader/readerComposerDraft';

/**
 * Regression for UI-04: a composer draft belongs to one paper, survives the
 * margin closing and a restart, and can be discarded.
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

describe('reader composer drafts', () => {
  it('keeps one draft per paper and restores it', () => {
    const store = fakeStorage();
    writeReaderComposerDraft('src-1', 'Title A', 'Body A', store, NOW);
    writeReaderComposerDraft('src-2', '', 'Body B', store, NOW);

    expect(readReaderComposerDraft('src-1', store, NOW)).toMatchObject({
      title: 'Title A',
      body: 'Body A',
    });
    expect(readReaderComposerDraft('src-2', store, NOW)?.body).toBe('Body B');
    expect(readReaderComposerDraft('src-3', store, NOW)).toBeNull();
  });

  it('removes the key when the composer is cleared', () => {
    const store = fakeStorage();
    writeReaderComposerDraft('src-1', 'Title', 'Body', store, NOW);
    writeReaderComposerDraft('src-1', '', '', store, NOW);
    expect(readReaderComposerDraft('src-1', store, NOW)).toBeNull();
  });

  it('drops a draft older than the limit', () => {
    const store = fakeStorage();
    writeReaderComposerDraft('src-1', '', 'Old body', store, NOW - COMPOSER_DRAFT_MAX_AGE_MS - 1);
    expect(readReaderComposerDraft('src-1', store, NOW)).toBeNull();
  });

  it('discards explicitly and tolerates unavailable or corrupt storage', () => {
    const store = fakeStorage();
    writeReaderComposerDraft('src-1', '', 'Body', store, NOW);
    clearReaderComposerDraft('src-1', store);
    expect(readReaderComposerDraft('src-1', store, NOW)).toBeNull();

    store.setItem('researchSpace.readerComposerDraft.src-9', 'not json');
    expect(readReaderComposerDraft('src-9', store, NOW)).toBeNull();
    expect(readReaderComposerDraft('src-1', null, NOW)).toBeNull();
    expect(() => writeReaderComposerDraft('src-1', '', 'B', null, NOW)).not.toThrow();
  });
});
