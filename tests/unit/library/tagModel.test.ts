import { describe, expect, it } from 'vitest';
import { distinctTags, filterByTag } from '../../../src/features/library/tagModel';

const tagsOf = (item: { tags: readonly string[] }): readonly string[] => item.tags;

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
