import { describe, expect, it } from 'vitest';
import {
  formatCitation,
  insertCitation,
  knownKeys,
  normalizeLocator,
  searchSources,
  unknownKeys,
  wouldDuplicate,
  type CitationSource,
} from '../../../src/features/notes/citationPickerModel';

const library: CitationSource[] = [
  {
    id: 's1',
    citeKey: 'vaswani2017attention',
    title: 'Attention Is All You Need',
    authors: ['Ashish Vaswani', 'Noam Shazeer'],
    year: 2017,
  },
  {
    id: 's2',
    citeKey: 'lewis2020retrievalaugmented',
    title: 'Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks',
    authors: ['Patrick Lewis'],
    year: 2020,
  },
  {
    id: 's3',
    citeKey: 'okafor2024sparse',
    title: 'Sparse Routing in Transformer Language Models',
    authors: ['Mira Okafor'],
    year: 2024,
  },
];

function ids(sources: readonly CitationSource[]): string[] {
  return sources.map((source) => source.id);
}

describe('searchSources', () => {
  it.each([
    { label: 'a title word', query: 'attention', expected: ['s1'] },
    { label: 'a title word prefix', query: 'att', expected: ['s1'] },
    { label: 'an author family name', query: 'okafor', expected: ['s3'] },
    { label: 'an author given name', query: 'patrick', expected: ['s2'] },
    { label: 'a year', query: '2020', expected: ['s2'] },
    { label: 'a cite-key fragment', query: 'retrievalaugmented', expected: ['s2'] },
    { label: 'mixed case', query: 'ATTENTION', expected: ['s1'] },
    { label: 'every term of a multi-word query', query: 'attention need', expected: ['s1'] },
    { label: 'no match', query: 'quantum', expected: [] },
  ])('ranks by $label', ({ query, expected }) => {
    expect(ids(searchSources(library, query))).toEqual(expected);
  });

  it('requires a word prefix rather than an infix', () => {
    const prefixLibrary: CitationSource[] = [
      {
        id: 'deep',
        citeKey: 'smith2020deep',
        title: 'Deep Learning',
        authors: ['Jane Smith'],
        year: 2020,
      },
    ];

    expect(ids(searchSources(prefixLibrary, 'lear'))).toEqual(['deep']);
    expect(ids(searchSources(prefixLibrary, 'earning'))).toEqual([]);
  });

  it('scores a title hit above an author hit', () => {
    const ranking: CitationSource[] = [
      {
        id: 'title',
        citeKey: 'a2024alpha',
        title: 'Widget methods',
        authors: ['Ann Alpha'],
        year: 2024,
      },
      {
        id: 'author',
        citeKey: 'b2024beta',
        title: 'Other study',
        authors: ['Widget Person'],
        year: 2024,
      },
      {
        id: 'none',
        citeKey: 'c2024gamma',
        title: 'Another study',
        authors: ['Other Person'],
        year: 2024,
      },
    ];

    expect(ids(searchSources(ranking, 'widget'))).toEqual(['title', 'author']);
  });

  it('scores an author hit above a year hit', () => {
    const ranking: CitationSource[] = [
      {
        id: 'author',
        citeKey: 'author2021x',
        title: 'First',
        authors: ['2020 Researcher'],
        year: 2021,
      },
      {
        id: 'year',
        citeKey: 'year2022y',
        title: 'Second',
        authors: ['Someone Else'],
        year: 2020,
      },
    ];

    expect(ids(searchSources(ranking, '2020'))).toEqual(['author', 'year']);
  });

  it('returns the library in order for an empty query', () => {
    expect(ids(searchSources(library, ''))).toEqual(['s1', 's2', 's3']);
    expect(ids(searchSources(library, '   '))).toEqual(['s1', 's2', 's3']);
  });
});

describe('insertCitation', () => {
  it.each([
    {
      label: 'in an empty note',
      body: '',
      caret: 0,
      locator: undefined,
      expected: '[@key]',
      nextCaret: 6,
    },
    {
      label: 'at the start',
      body: 'Text.',
      caret: 0,
      locator: undefined,
      expected: '[@key] Text.',
      nextCaret: 7,
    },
    {
      label: 'in the middle after a space',
      body: 'Alpha beta',
      caret: 6,
      locator: undefined,
      expected: 'Alpha [@key] beta',
      nextCaret: 13,
    },
    {
      label: 'at the end',
      body: 'Alpha',
      caret: 5,
      locator: undefined,
      expected: 'Alpha [@key]',
      nextCaret: 12,
    },
    {
      label: 'before existing punctuation',
      body: 'Alpha beta.',
      caret: 10,
      locator: undefined,
      expected: 'Alpha beta [@key].',
      nextCaret: 17,
    },
    {
      label: 'after terminal punctuation at the end',
      body: 'Alpha.',
      caret: 6,
      locator: undefined,
      expected: 'Alpha. [@key]',
      nextCaret: 13,
    },
    {
      label: 'before an existing space',
      body: 'Alpha beta',
      caret: 5,
      locator: undefined,
      expected: 'Alpha [@key] beta',
      nextCaret: 12,
    },
    {
      label: 'with a page locator',
      body: 'Alpha',
      caret: 5,
      locator: 'p. 12',
      expected: 'Alpha [@key, p. 12]',
      nextCaret: 19,
    },
    {
      label: 'with a bare numeric locator',
      body: 'Alpha',
      caret: 5,
      locator: '12',
      expected: 'Alpha [@key, p. 12]',
      nextCaret: 19,
    },
    {
      label: 'past the end of the body',
      body: 'abc',
      caret: 99,
      locator: undefined,
      expected: 'abc [@key]',
      nextCaret: 10,
    },
    {
      label: 'before the start of the body',
      body: 'abc',
      caret: -5,
      locator: undefined,
      expected: '[@key] abc',
      nextCaret: 7,
    },
  ])('inserts $label', ({ body, caret, locator, expected, nextCaret }) => {
    const result = insertCitation(body, caret, 'key', locator);

    expect(result.body).toBe(expected);
    expect(result.nextCaret).toBe(nextCaret);
  });
});

describe('formatting and locators', () => {
  it.each([
    { label: 'a marker without a locator', locator: null, expected: '[@key]' },
    { label: 'a normalised numeric locator', locator: '12', expected: '[@key, p. 12]' },
    { label: 'an explicit page range', locator: 'pp. 4-6', expected: '[@key, pp. 4-6]' },
  ])('formats $label', ({ locator, expected }) => {
    expect(formatCitation('key', locator)).toBe(expected);
  });

  it.each([
    { input: 'p. 12', expected: 'p. 12' },
    { input: 'P.12', expected: 'p. 12' },
    { input: 'pp. 12-14', expected: 'pp. 12-14' },
    { input: ' 12 ', expected: 'p. 12' },
    { input: 'Section 3', expected: 'Section 3' },
    { input: '', expected: null },
    { input: null, expected: null },
  ])('normalises the locator $input', ({ input, expected }) => {
    expect(normalizeLocator(input)).toBe(expected);
  });
});

describe('duplicate detection', () => {
  it.each([
    { label: 'a bare marker', body: 'See [@key].', key: 'key', expected: true },
    { label: 'a marker with a locator', body: 'See [@key, p. 4].', key: 'key', expected: true },
    { label: 'a different key', body: 'See [@other].', key: 'key', expected: false },
    { label: 'no citations', body: 'Plain text.', key: 'key', expected: false },
    { label: 'a key that is only a prefix', body: 'See [@keytwo].', key: 'key', expected: false },
  ])('detects $label', ({ body, key, expected }) => {
    expect(wouldDuplicate(body, key)).toBe(expected);
  });

  it('collects distinct known keys in body order', () => {
    const keys = knownKeys('A [@one] then [@two, p. 3], [@one] again.');

    expect(keys.size).toBe(2);
    expect(keys.has('one')).toBe(true);
    expect(keys.has('two')).toBe(true);
    expect([...keys]).toEqual(['one', 'two']);
    expect(knownKeys('no markers').size).toBe(0);
  });
});

describe('unknownKeys', () => {
  it('returns cited keys that match no source', () => {
    expect(unknownKeys('A [@vaswani2017attention] and [@missing, p. 2].', library)).toEqual([
      'missing',
    ]);
  });

  it('returns nothing when every cited key is known', () => {
    expect(unknownKeys('A [@vaswani2017attention].', library)).toEqual([]);
  });

  it('deduplicates unknown keys in body order', () => {
    expect(unknownKeys('[@z] [@missing] [@z]', library)).toEqual(['z', 'missing']);
  });
});
