import { describe, expect, it } from 'vitest';
import {
  TAG_DUPLICATE_MESSAGE,
  TAG_LIMIT,
  TAG_LIMIT_MESSAGE,
  TAG_MAX_CHARS,
  TAG_TOO_LONG_MESSAGE,
  addTag,
  hasTag,
  normalizeTags,
  planTagsToAdd,
  removeTag,
} from '../../../src/lib/tags';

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

  it('reports too-long without adding a tag over the character cap', () => {
    const tags = ['one'];
    const tooLong = 'x'.repeat(TAG_MAX_CHARS + 1);

    const result = addTag(tags, tooLong);

    expect(result.outcome).toBe('too-long');
    expect(result.tags).toEqual(tags);
  });

  it('accepts a tag exactly at the character cap', () => {
    const atLimit = 'x'.repeat(TAG_MAX_CHARS);

    const result = addTag([], atLimit);

    expect(result.outcome).toBe('added');
    expect(result.tags).toEqual([atLimit]);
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

describe('planTagsToAdd', () => {
  it.each([
    {
      label: 'adds every new tag in order',
      current: ['review'],
      incoming: ['ML', 'NLP'],
      tags: ['review', 'ML', 'NLP'],
      added: ['ML', 'NLP'],
      outcome: 'added',
    },
    {
      label: 'unions case-insensitively and keeps the first spelling',
      current: ['ML'],
      incoming: ['ml', 'NLP'],
      tags: ['ML', 'NLP'],
      added: ['NLP'],
      outcome: 'added',
    },
    {
      label: 'trims both sides before planning',
      current: ['  ML  '],
      incoming: ['  nlp  '],
      tags: ['ML', 'nlp'],
      added: ['nlp'],
      outcome: 'added',
    },
    {
      label: 'collapses duplicates inside the incoming list',
      current: [],
      incoming: [' ML ', 'ml'],
      tags: ['ML'],
      added: ['ML'],
      outcome: 'added',
    },
    {
      label: 'reports duplicate when nothing is new',
      current: ['ML'],
      incoming: ['ml', 'ML'],
      tags: ['ML'],
      added: [],
      outcome: 'duplicate',
    },
    {
      label: 'reports duplicate for an empty incoming list',
      current: ['ML'],
      incoming: [],
      tags: ['ML'],
      added: [],
      outcome: 'duplicate',
    },
  ])('$label', ({ current, incoming, tags, added, outcome }) => {
    const result = planTagsToAdd(current, incoming);

    expect(result).toEqual({ tags, added, outcome });
  });

  it('accepts a union that lands exactly on the limit', () => {
    const current = Array.from({ length: TAG_LIMIT - 1 }, (_value, index) => `tag-${index}`);

    const result = planTagsToAdd(current, ['last']);

    expect(result.outcome).toBe('added');
    expect(result.tags).toHaveLength(TAG_LIMIT);
    expect(result.added).toEqual(['last']);
  });

  it('reports limit and adds nothing when the union would exceed the limit', () => {
    const current = Array.from({ length: TAG_LIMIT }, (_value, index) => `tag-${index}`);

    const result = planTagsToAdd(current, ['one more']);

    expect(result.outcome).toBe('limit');
    expect(result.tags).toEqual(current);
    expect(result.tags).toHaveLength(TAG_LIMIT);
    expect(result.added).toEqual([]);
  });

  it('does not count a duplicate against a full list', () => {
    const current = Array.from({ length: TAG_LIMIT }, (_value, index) => `tag-${index}`);

    const result = planTagsToAdd(current, ['TAG-0']);

    expect(result.outcome).toBe('duplicate');
    expect(result.added).toEqual([]);
  });

  it('reports too-long and adds nothing when a new tag is over the cap', () => {
    const result = planTagsToAdd(['kept'], ['x'.repeat(TAG_MAX_CHARS + 1)]);

    expect(result.outcome).toBe('too-long');
    expect(result.tags).toEqual(['kept']);
    expect(result.added).toEqual([]);
  });

  it('does not count a duplicate over-long tag as new', () => {
    const long = 'x'.repeat(TAG_MAX_CHARS + 1);

    const result = planTagsToAdd([long], [long]);

    expect(result.outcome).toBe('duplicate');
  });

  it('counts only the new tags when several would overflow', () => {
    const current = Array.from({ length: TAG_LIMIT - 1 }, (_value, index) => `tag-${index}`);

    const result = planTagsToAdd(current, ['tag-0', 'new-a', 'new-b']);

    expect(result.outcome).toBe('limit');
    expect(result.tags).toEqual(current);
    expect(result.added).toEqual([]);
  });

  it('does not mutate either input', () => {
    const current = [' ML '];
    const incoming = ['nlp'];

    planTagsToAdd(current, incoming);

    expect(current).toEqual([' ML ']);
    expect(incoming).toEqual(['nlp']);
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

  it('states the 64-character tag limit with its number', () => {
    expect(TAG_TOO_LONG_MESSAGE).toContain(String(TAG_MAX_CHARS));
    expect(TAG_TOO_LONG_MESSAGE).toBe('A tag is limited to 64 characters.');
  });
});
