import { describe, expect, it } from 'vitest';
import {
  defaultKeepId,
  findDuplicateGroups,
  normalizeDoi,
  type DuplicateScanRow,
} from '../../../src/features/library/mergeModel';

describe('normalizeDoi', () => {
  it.each([
    ['a plain DOI', '10.5555/ABC', '10.5555/abc'],
    ['surrounding whitespace', '  10.5555/Abc  ', '10.5555/abc'],
    ['a doi: prefix', 'doi:10.5555/ABC', '10.5555/abc'],
    ['a capitalised prefix with a space', 'DOI: 10.5555/Abc', '10.5555/abc'],
    ['a doi.org URL', 'https://doi.org/10.5555/ABC', '10.5555/abc'],
    ['an http dx.doi.org URL', 'http://dx.doi.org/10.5555/abc', '10.5555/abc'],
    ['a non-resolver URL', 'https://example.com/x/Y', 'https://example.com/x/y'],
    ['an empty string', '', null],
    ['whitespace only', '   ', null],
    ['a bare prefix', 'doi:', null],
    ['null', null, null],
    ['undefined', undefined, null],
  ])('normalises %s', (_label, input, expected) => {
    expect(normalizeDoi(input)).toBe(expected);
  });
});

describe('findDuplicateGroups', () => {
  const rows: DuplicateScanRow[] = [
    { id: 'src-a', title: 'First copy', doi: '10.5555/ABC' },
    { id: 'src-b', title: 'Second copy', doi: '  10.5555/abc ' },
    { id: 'src-c', title: 'A different paper', doi: '10.1000/xyz' },
    { id: 'src-d', title: 'No DOI', doi: null },
    { id: 'src-e', title: 'Blank DOI', doi: '   ' },
    { id: 'src-f', title: 'Undefined DOI' },
    { id: 'src-g', title: 'Third copy', doi: 'doi:10.5555/Abc' },
  ];

  it('groups rows that share a normalised DOI and ignores singletons and blanks', () => {
    const groups = findDuplicateGroups(rows);

    expect(groups).toHaveLength(1);
    expect(groups[0]?.doi).toBe('10.5555/abc');
    expect(groups[0]?.rows.map((row) => row.id)).toEqual(['src-a', 'src-b', 'src-g']);
  });

  it('keeps rows in their input order inside a group', () => {
    const grouped = findDuplicateGroups([
      { id: 'src-c', title: 'A different paper', doi: '10.1000/xyz' },
      { id: 'src-a', title: 'First copy', doi: '10.5555/ABC' },
      { id: 'src-b', title: 'Second copy', doi: '  10.5555/abc ' },
    ]);

    expect(grouped[0]?.rows.map((row) => row.title)).toEqual(['First copy', 'Second copy']);
  });

  it('sorts groups by DOI so the dialog opens deterministically', () => {
    const groups = findDuplicateGroups([
      { id: 'z1', title: 'Z first', doi: '10.9/z' },
      { id: 'z2', title: 'Z second', doi: '10.9/z' },
      { id: 'a1', title: 'A first', doi: '10.1/a' },
      { id: 'a2', title: 'A second', doi: '10.1/a' },
    ]);

    expect(groups.map((group) => group.doi)).toEqual(['10.1/a', '10.9/z']);
  });

  it('returns nothing for an empty list or a list without repeats', () => {
    expect(findDuplicateGroups([])).toEqual([]);
    expect(
      findDuplicateGroups([
        { id: 'src-1', title: 'One', doi: '10.1/one' },
        { id: 'src-2', title: 'Two', doi: '10.1/two' },
      ]),
    ).toEqual([]);
  });
});

describe('defaultKeepId', () => {
  it('keeps the first row of the group', () => {
    const group = findDuplicateGroups([
      { id: 'older', title: 'Older', doi: '10.1/x' },
      { id: 'newer', title: 'Newer', doi: '10.1/x' },
    ])[0];

    expect(group).toBeDefined();
    if (group === undefined) return;
    expect(defaultKeepId(group)).toBe('older');
  });

  it('rejects an impossible empty group instead of returning nothing', () => {
    expect(() => defaultKeepId({ doi: '10.1/x', rows: [] })).toThrow(/at least two rows/);
  });
});
