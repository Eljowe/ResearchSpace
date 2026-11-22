import { describe, expect, it } from 'vitest';
import { IpcError, type SourceDuplicateRow } from '../../../src/services/contracts';
import { duplicateEntry, groupDuplicates, scanDuplicates } from '../../../src/services/duplicates';

interface RowInput {
  doi?: string | null;
  contentHash?: string | null;
}

function row(id: string, input: RowInput = {}): SourceDuplicateRow {
  return {
    id,
    title: `Paper ${id}`,
    doi: input.doi ?? null,
    contentHash: input.contentHash ?? null,
  };
}

describe('groupDuplicates', () => {
  it('returns nothing for an empty library or one without repeats', () => {
    expect(groupDuplicates([])).toEqual([]);
    expect(
      groupDuplicates([
        row('a', { doi: '10.1/a', contentHash: 'hash-a' }),
        row('b', { doi: '10.1/b', contentHash: 'hash-b' }),
      ]),
    ).toEqual([]);
  });

  it('groups rows that share one file hash as same-hash', () => {
    const groups = groupDuplicates([
      row('a', { doi: '10.1/a', contentHash: 'hash-a' }),
      row('b', { doi: '10.1/a', contentHash: 'hash-a' }),
    ]);

    expect(groups).toHaveLength(1);
    expect(groups[0]?.kind).toBe('same-hash');
    expect(groups[0]?.key).toBe('hash-a');
    expect(groups[0]?.rows.map((item) => item.id)).toEqual(['a', 'b']);
  });

  it('surfaces a DOI group with differing hashes as same-doi', () => {
    const groups = groupDuplicates([
      row('a', { doi: '10.5555/ABC', contentHash: 'hash-a' }),
      row('b', { doi: 'doi:10.5555/abc', contentHash: 'hash-b' }),
    ]);

    expect(groups).toHaveLength(1);
    expect(groups[0]?.kind).toBe('same-doi');
    expect(groups[0]?.key).toBe('10.5555/abc');
    expect(groups[0]?.rows.map((item) => item.id)).toEqual(['a', 'b']);
  });

  it('surfaces a DOI group with unknown hashes as same-doi', () => {
    const groups = groupDuplicates([
      row('a', { doi: 'https://doi.org/10.1000/Shared' }),
      row('b', { doi: '10.1000/shared', contentHash: '' }),
    ]);

    expect(groups).toHaveLength(1);
    expect(groups[0]?.kind).toBe('same-doi');
    expect(groups[0]?.key).toBe('10.1000/shared');
  });

  it('keeps one merge per paper when two of three rows share bytes', () => {
    const groups = groupDuplicates([
      row('a', { doi: '10.1000/x', contentHash: 'hash-a' }),
      row('b', { doi: '10.1000/x', contentHash: 'hash-a' }),
      row('c', { doi: '10.1000/x', contentHash: 'hash-c' }),
    ]);

    expect(groups).toHaveLength(1);
    expect(groups[0]?.kind).toBe('same-doi');
    expect(groups[0]?.rows.map((item) => item.id)).toEqual(['a', 'b', 'c']);
  });

  it('ignores rows with a blank DOI or hash', () => {
    const grouped = groupDuplicates([
      row('a', { doi: '   ', contentHash: '  ' }),
      row('b', { doi: null, contentHash: null }),
      row('c'),
    ]);

    expect(grouped).toEqual([]);
  });

  it('orders hash groups first, then DOI groups, each by key', () => {
    const groups = groupDuplicates([
      row('doi-z1', { doi: '10.9/z' }),
      row('doi-z2', { doi: '10.9/z' }),
      row('doi-a1', { doi: '10.1/a' }),
      row('doi-a2', { doi: '10.1/a' }),
      row('hash-b1', { contentHash: 'hash-b' }),
      row('hash-b2', { contentHash: 'hash-b' }),
      row('hash-a1', { contentHash: 'hash-a' }),
      row('hash-a2', { contentHash: 'hash-a' }),
    ]);

    expect(groups.map((group) => `${group.kind}:${group.key}`)).toEqual([
      'same-hash:hash-a',
      'same-hash:hash-b',
      'same-doi:10.1/a',
      'same-doi:10.9/z',
    ]);
  });

  it('reports the ungrouped remainder of a shared hash after a DOI group', () => {
    const groups = groupDuplicates([
      row('a', { doi: '10.1000/x', contentHash: 'hash-a' }),
      row('b', { doi: '10.1000/x', contentHash: 'hash-b' }),
      row('c', { doi: '10.1000/y', contentHash: 'hash-a' }),
      row('d', { doi: '10.1000/y', contentHash: 'hash-a' }),
    ]);

    // `a` is resolved by its DOI group with `b`; `c` and `d` still share bytes,
    // so they come back as their own hash group rather than vanishing.
    expect(groups.map((group) => `${group.kind}:${group.key}`)).toEqual([
      'same-hash:hash-a',
      'same-doi:10.1000/x',
    ]);
    expect(groups[0]?.rows.map((item) => item.id)).toEqual(['c', 'd']);
  });
});

describe('duplicateEntry', () => {
  it('maps a group to the dialog entry with the first row as keeper', () => {
    const group = groupDuplicates([
      row('first', { doi: '10.1/x' }),
      row('second', { doi: '10.1/x' }),
    ])[0];

    expect(group).toBeDefined();
    if (group === undefined) return;

    expect(duplicateEntry(group)).toEqual({
      kind: 'group',
      doi: '10.1/x',
      ids: ['first', 'second'],
      keepId: 'first',
    });
  });

  it('throws rather than returning an impossible empty group', () => {
    expect(() => duplicateEntry({ kind: 'same-hash', key: 'hash-a', rows: [] })).toThrow(
      /at least two rows/,
    );
  });
});

describe('scanDuplicates in a plain browser', () => {
  it('refuses to scan the seed rows with a typed desktop-only error', async () => {
    await expect(scanDuplicates()).rejects.toMatchObject({
      code: 'E_VALIDATION',
      message: 'Duplicate scan needs the desktop app.',
    });
    await expect(scanDuplicates()).rejects.toBeInstanceOf(IpcError);
  });
});
