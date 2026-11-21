import { describe, expect, it } from 'vitest';
import {
  TAG_DUPLICATE_MESSAGE,
  TAG_LIMIT_MESSAGE,
  addTag,
  distinctTags,
  filterByTag,
  hasTag,
  normalizeTags,
  removeTag,
} from '../../../src/features/library/tagModel';
import { TAG_LIMIT } from '../../../src/services/contracts';

const tagsOf = (item: { tags: readonly string[] }): readonly string[] => item.tags;

describe('normalizeTags', () => {
  it.each([
    { label: 'nothing', input: [], expected: [] },
    { label: 'surrounding space', input: ['  ML  '], expected: ['ML'] },
    { label: 'blank entries', input: ['', '   ', '\t'], expected: [] },
    { label: 'case duplicates', input: ['ML', 'ml', 'Ml'], expected: ['ML'] },
    {
      label: 'duplicates across positions',
      input: ['Deep Learning', 'NLP', 'deep learning', 'nlp'],
      expected: ['Deep Learning', 'NLP'],
    },
    { label: 'distinct tags', input: ['b', 'a'], expected: ['b', 'a'] },
  ])('handles $label', ({ input, expected }) => {
    expect(normalizeTags(input)).toEqual(expected);
  });

  it('does not mutate its input', () => {
    const input = [' ML ', 'ml'];
    normalizeTags(input);
    expect(input).toEqual([' ML ', 'ml']);
  });
});

describe('hasTag', () => {
  it.each([
    { label: 'an exact match', tags: ['ML'], candidate: 'ML', expected: true },
    { label: 'a case difference', tags: ['ML'], candidate: 'ml', expected: true },
    { label: 'surrounding space', tags: ['ML'], candidate: '  ml  ', expected: true },
    { label: 'a prefix only', tags: ['json-ld'], candidate: 'json', expected: false },
    { label: 'an empty candidate', tags: ['ML'], candidate: '   ', expected: false },
    { label: 'an empty list', tags: [], candidate: 'ml', expected: false },
  ])('reports $label', ({ tags, candidate, expected }) => {
    expect(hasTag(tags, candidate)).toBe(expected);
  });
});

describe('addTag', () => {
  it.each([
    {
      label: 'appends a new tag',
      tags: ['one'],
      candidate: 'Two',
      expected: ['one', 'Two'],
      outcome: 'added',
    },
    {
      label: 'appends after trimming',
      tags: [],
      candidate: '  spaced  ',
      expected: ['spaced'],
      outcome: 'added',
    },
    {
      label: 'reports a case-insensitive duplicate',
      tags: ['ML'],
      candidate: ' ml ',
      expected: ['ML'],
      outcome: 'duplicate',
    },
    {
      label: 'ignores an empty candidate',
      tags: ['one'],
      candidate: '   ',
      expected: ['one'],
      outcome: 'empty',
    },
  ])('$label', ({ tags, candidate, expected, outcome }) => {
    const result = addTag(tags, candidate);

    expect(result.outcome).toBe(outcome);
    expect(result.tags).toEqual(expected);
  });

  it('reports limit when the list is full', () => {
    const tags = Array.from({ length: TAG_LIMIT }, (_value, index) => `tag-${index}`);

    const result = addTag(tags, 'one more');

    expect(result.outcome).toBe('limit');
    expect(result.tags).toEqual(tags);
    expect(result.tags).toHaveLength(TAG_LIMIT);
  });

  it('accepts the last free slot', () => {
    const tags = Array.from({ length: TAG_LIMIT - 1 }, (_value, index) => `tag-${index}`);

    const result = addTag(tags, 'last');

    expect(result.outcome).toBe('added');
    expect(result.tags).toHaveLength(TAG_LIMIT);
  });

  it('does not mutate the list it was given', () => {
    const tags = ['one'];
    addTag(tags, 'two');
    expect(tags).toEqual(['one']);
  });
});

describe('removeTag', () => {
  it.each([
    {
      label: 'removes case-insensitively',
      tags: ['ML', 'NLP'],
      candidate: 'ml',
      expected: ['NLP'],
    },
    { label: 'ignores an absent tag', tags: ['ML'], candidate: 'nlp', expected: ['ML'] },
    { label: 'handles a prefix only', tags: ['json-ld'], candidate: 'json', expected: ['json-ld'] },
    { label: 'handles an empty list', tags: [], candidate: 'ml', expected: [] },
  ])('$label', ({ tags, candidate, expected }) => {
    expect(removeTag(tags, candidate)).toEqual(expected);
  });
});

describe('distinctTags', () => {
  it('collects distinct tags case-insensitively and sorts them', () => {
    const items = [{ tags: ['beta', 'Alpha'] }, { tags: ['ALPHA', 'gamma'] }, { tags: ['', '  '] }];

    expect(distinctTags(items, tagsOf)).toEqual(['Alpha', 'beta', 'gamma']);
  });

  it('returns nothing for an empty library', () => {
    expect(distinctTags([], tagsOf)).toEqual([]);
  });
});

describe('filterByTag', () => {
  const items = [
    { id: 'a', tags: ['ML', 'review'] },
    { id: 'b', tags: ['nlp'] },
    { id: 'c', tags: [] },
  ];
  const ids = (values: readonly { id: string }[]): string[] => values.map((value) => value.id);

  it.each([
    { label: 'null keeps everything', tag: null, expected: ['a', 'b', 'c'] },
    { label: 'a blank tag keeps everything', tag: '   ', expected: ['a', 'b', 'c'] },
    { label: 'an exact match', tag: 'ML', expected: ['a'] },
    { label: 'a case-insensitive match', tag: 'ml', expected: ['a'] },
    { label: 'a different tag', tag: 'NLP', expected: ['b'] },
    { label: 'an unmatched tag', tag: 'quantum', expected: [] },
  ])('$label', ({ tag, expected }) => {
    expect(ids(filterByTag(items, tag, tagsOf))).toEqual(expected);
  });

  it('does not mutate the list', () => {
    const original = [...items];
    filterByTag(items, 'ml', tagsOf);
    expect(items).toEqual(original);
  });
});

describe('tag messages', () => {
  it('states the duplicate case in words', () => {
    expect(TAG_DUPLICATE_MESSAGE).toBe('That tag is already on this paper.');
  });

  it('states the 50-tag limit with its number', () => {
    expect(TAG_LIMIT_MESSAGE).toContain(String(TAG_LIMIT));
    expect(TAG_LIMIT_MESSAGE).toBe('A paper can carry at most 50 tags.');
  });
});
