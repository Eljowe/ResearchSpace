import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RECENT_SEARCH_KEY,
  RECENT_SEARCH_LIMIT,
  RECENT_SEARCH_MAX_CHARS,
  addRecentSearch,
  clearRecentSearches,
  parseRecentSearches,
  readRecentSearches,
  writeRecentSearches,
} from '../../../src/features/search/recentSearches';

/** A minimal `localStorage` stand-in; the page only reads these three members. */
function fakeStorage(initial: Record<string, string> = {}): {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
  values: Map<string, string>;
} {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
    values,
  };
}

const limitQueries = Array.from(
  { length: RECENT_SEARCH_LIMIT },
  (_, index) => `query-${index + 1}`,
);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('parseRecentSearches', () => {
  const cases: Array<{ name: string; value: unknown; expected: string[] }> = [
    { name: 'an empty array', value: [], expected: [] },
    {
      name: 'trims entries and keeps their order',
      value: [' routing ', 'attention'],
      expected: ['routing', 'attention'],
    },
    { name: 'drops blank entries', value: ['', '   ', 'routing'], expected: ['routing'] },
    {
      name: 'dedupes case-insensitively, keeping the first spelling',
      value: ['Routing', 'routing', 'ROUTING'],
      expected: ['Routing'],
    },
    {
      name: 'drops a query longer than the character cap',
      value: ['x'.repeat(RECENT_SEARCH_MAX_CHARS + 1), 'ok'],
      expected: ['ok'],
    },
    {
      name: 'keeps a query exactly at the character cap',
      value: ['x'.repeat(RECENT_SEARCH_MAX_CHARS)],
      expected: ['x'.repeat(RECENT_SEARCH_MAX_CHARS)],
    },
    {
      name: 'drops members that are not strings',
      value: ['routing', 7, null, undefined, { q: 'routing' }, true],
      expected: ['routing'],
    },
    {
      name: 'caps the list at the limit',
      value: [...limitQueries, 'query-9', 'query-10'],
      expected: limitQueries,
    },
    { name: 'a string instead of an array', value: 'routing', expected: [] },
    { name: 'null', value: null, expected: [] },
    { name: 'an object keyed by index', value: { 0: 'routing' }, expected: [] },
  ];

  it.each(cases)('$name', ({ value, expected }) => {
    expect(parseRecentSearches(value)).toEqual(expected);
  });
});

describe('addRecentSearch', () => {
  const cases: Array<{ name: string; list: string[]; query: string; expected: string[] }> = [
    {
      name: 'prepends a new query',
      list: ['attention'],
      query: 'routing',
      expected: ['routing', 'attention'],
    },
    {
      name: 'moves an existing case-insensitive match first with the new spelling',
      list: ['Routing', 'attention', 'retrieval'],
      query: 'routing',
      expected: ['routing', 'attention', 'retrieval'],
    },
    { name: 'trims the query it records', list: [], query: '  routing  ', expected: ['routing'] },
    { name: 'ignores a blank query', list: ['attention'], query: '   ', expected: ['attention'] },
    {
      name: 'ignores a query longer than the character cap',
      list: ['attention'],
      query: 'x'.repeat(RECENT_SEARCH_MAX_CHARS + 1),
      expected: ['attention'],
    },
    {
      name: 'caps the list at the limit, dropping the oldest',
      list: limitQueries,
      query: 'newest',
      expected: ['newest', ...limitQueries.slice(0, RECENT_SEARCH_LIMIT - 1)],
    },
    {
      name: 'keeps a repeated query within the limit without growing the list',
      list: [...limitQueries],
      query: 'query-4',
      expected: ['query-4', ...limitQueries.filter((entry) => entry !== 'query-4')],
    },
  ];

  it.each(cases)('$name', ({ list, query, expected }) => {
    expect(addRecentSearch(list, query)).toEqual(expected);
  });

  it('never mutates the input list', () => {
    const input = ['attention', 'routing'];
    addRecentSearch(input, 'retrieval');
    expect(input).toEqual(['attention', 'routing']);
  });
});

describe('recent search storage', () => {
  it('round-trips the list through localStorage', () => {
    const storage = fakeStorage();
    vi.stubGlobal('localStorage', storage);

    writeRecentSearches(['routing', 'attention']);

    expect(readRecentSearches()).toEqual(['routing', 'attention']);
    expect(storage.getItem(RECENT_SEARCH_KEY)).toBe(JSON.stringify(['routing', 'attention']));
  });

  it('removes the key when the list becomes empty', () => {
    const storage = fakeStorage({
      [RECENT_SEARCH_KEY]: JSON.stringify(['routing']),
    });
    vi.stubGlobal('localStorage', storage);

    writeRecentSearches([]);

    expect(readRecentSearches()).toEqual([]);
    expect(storage.getItem(RECENT_SEARCH_KEY)).toBeNull();
  });

  it('treats malformed stored JSON as an empty list', () => {
    const storage = fakeStorage({ [RECENT_SEARCH_KEY]: '{not json' });
    vi.stubGlobal('localStorage', storage);

    expect(readRecentSearches()).toEqual([]);
  });

  it('clears the list from storage', () => {
    const storage = fakeStorage({ [RECENT_SEARCH_KEY]: JSON.stringify(['routing']) });
    vi.stubGlobal('localStorage', storage);
    expect(readRecentSearches()).toEqual(['routing']);

    clearRecentSearches();

    expect(storage.getItem(RECENT_SEARCH_KEY)).toBeNull();
    expect(readRecentSearches()).toEqual([]);
  });

  it('survives storage whose members throw', () => {
    const throwing = {
      getItem: () => {
        throw new Error('storage blocked');
      },
      setItem: () => {
        throw new Error('storage blocked');
      },
      removeItem: () => {
        throw new Error('storage blocked');
      },
    };
    vi.stubGlobal('localStorage', throwing);

    expect(readRecentSearches()).toEqual([]);
    expect(() => writeRecentSearches(['routing'])).not.toThrow();
    expect(() => clearRecentSearches()).not.toThrow();
  });

  it('survives an absent localStorage', () => {
    vi.stubGlobal('localStorage', undefined);

    expect(readRecentSearches()).toEqual([]);
    expect(() => writeRecentSearches(['routing'])).not.toThrow();
    expect(() => clearRecentSearches()).not.toThrow();
  });
});
