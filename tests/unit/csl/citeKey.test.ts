import { describe, expect, it } from 'vitest';
import { citeKey, uniqueCiteKey, uniqueCiteKeys } from '../../../src/lib/csl/citeKey';
import type { CslItem } from '../../../src/lib/csl/types';

const SMITH: CslItem = {
  type: 'article-journal',
  title: 'Alpha Study of Things',
  author: [{ family: 'Smith', given: 'Jane' }],
  issued: { 'date-parts': [[2020]] },
};

interface KeyCase {
  name: string;
  item: CslItem;
  taken: string[];
  expected: string;
}

const cases: KeyCase[] = [
  {
    name: 'family, year and the first significant title word',
    item: {
      type: 'article-journal',
      title: 'Attention Is All You Need',
      author: [{ family: 'Vaswani', given: 'Ashish' }],
      issued: { 'date-parts': [[2017]] },
    },
    taken: [],
    expected: 'vaswani2017attention',
  },
  {
    name: 'skips stopwords in the title',
    item: { type: 'book', title: 'The Elements of Style', author: [{ family: 'Strunk' }] },
    taken: [],
    expected: 'strunkndelements',
  },
  {
    name: 'uses the literal author name',
    item: {
      type: 'report',
      title: 'State of AI',
      author: [{ literal: 'AI Index' }],
      issued: { year: 2024 },
    },
    taken: [],
    expected: 'aiindex2024state',
  },
  {
    name: 'folds diacritics in the family name',
    item: { type: 'article', title: 'Attention and Memory', author: [{ family: 'García' }] },
    taken: [],
    expected: 'garciandattention',
  },
  {
    name: 'falls back for a missing author and year',
    item: { type: 'other' },
    taken: [],
    expected: 'anonnduntitled',
  },
  {
    name: 'falls back when every title word is a stopword',
    item: {
      type: 'article',
      title: 'The Of And',
      author: [{ family: 'Doe' }],
      issued: { year: 2021 },
    },
    taken: [],
    expected: 'doe2021untitled',
  },
  {
    name: 'keeps the base key when it is free',
    item: SMITH,
    taken: ['other2020paper'],
    expected: 'smith2020alpha',
  },
  {
    name: 'inserts the first suffix after the year and before the keyword',
    item: SMITH,
    taken: ['smith2020alpha'],
    expected: 'smith2020aalpha',
  },
  {
    name: 'continues past the first suffix',
    item: SMITH,
    taken: ['smith2020alpha', 'smith2020aalpha'],
    expected: 'smith2020balpha',
  },
];

describe('cite key policy (M5-02)', () => {
  it.each(cases)('$name', ({ item, taken, expected }) => {
    expect(uniqueCiteKey(item, taken)).toBe(expected);
    if (taken.length === 0) expect(citeKey(item)).toBe(expected);
  });

  it('wraps the suffix from z to aa, matching the Rust generator', () => {
    const taken = new Set<string>(['smith2020alpha']);
    for (const letter of 'abcdefghijklmnopqrstuvwxyz') {
      taken.add(`smith2020${letter}alpha`);
    }

    expect(uniqueCiteKey(SMITH, taken)).toBe('smith2020aaalpha');
    expect(uniqueCiteKey(SMITH, new Set([...taken, 'smith2020aaalpha']))).toBe(
      'smith2020abalpha',
    );
  });

  it('assigns collection keys in order without rewriting an earlier item', () => {
    const twin: CslItem = { ...SMITH, author: [{ family: 'Smith', given: 'John' }] };
    const third: CslItem = { ...SMITH, author: [{ family: 'Smith', given: 'Jo' }] };

    expect(uniqueCiteKeys([SMITH, twin, third])).toEqual([
      'smith2020alpha',
      'smith2020aalpha',
      'smith2020balpha',
    ]);
  });

  it('starts after keys already stored by the library', () => {
    expect(uniqueCiteKeys([SMITH], ['smith2020alpha'])).toEqual(['smith2020aalpha']);
  });
});
