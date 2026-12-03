import { describe, expect, it } from 'vitest';
import {
  buildLibraryRows,
  defaultSortOrder,
  filterLibraryRows,
  LIBRARY_OVERSCAN,
  LIBRARY_ROW_HEIGHT,
  libraryCommand,
  nextRowIndex,
  rowFromSource,
  scopeSourcesToProject,
  settledRowScrollTop,
  skeletonRowCount,
  sortLibraryRows,
  visibleRowRange,
  type LibraryRow,
} from '../../../src/features/library/libraryModel';
import type { Source } from '../../../src/lib/db/types';

function source(overrides: Partial<Source> = {}): Source {
  return {
    id: 'src-1',
    title: 'Attention Is All You Need',
    authors: ['Ashish Vaswani', 'Noam Shazeer'],
    year: 2017,
    venue: 'NeurIPS',
    status: 'read',
    tags: ['nlp', 'transformers'],
    kind: 'pdf',
    addedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function row(overrides: Partial<LibraryRow> = {}): LibraryRow {
  return {
    id: 'src-1',
    title: 'A paper',
    authors: 'Doe, Jane',
    year: 2020,
    container: 'Journal',
    abstract: null,
    url: null,
    readingStatus: 'unread',
    citeKey: 'doe2020paper',
    tags: ['ml'],
    metadataIncomplete: false,
    addedAt: '2026-01-01T00:00:00.000Z',
    lastReadAt: null,
    ...overrides,
  };
}

describe('rowFromSource', () => {
  it('projects the derived columns and detects incomplete metadata', () => {
    expect(rowFromSource(source(), 'read')).toEqual({
      id: 'src-1',
      title: 'Attention Is All You Need',
      authors: 'Ashish Vaswani; Noam Shazeer',
      year: 2017,
      container: 'NeurIPS',
      abstract: null,
      url: null,
      readingStatus: 'read',
      citeKey: 'src-1',
      tags: ['nlp', 'transformers'],
      metadataIncomplete: false,
      addedAt: '2026-01-01T00:00:00.000Z',
      lastReadAt: null,
    });

    const incomplete = rowFromSource(
      source({ authors: [], year: null, venue: '  ', doi: null }),
      'unread',
    );
    expect(incomplete.metadataIncomplete).toBe(true);
  });

  it('lets callers override tags and status for the browser overlays', () => {
    const rows = buildLibraryRows([source({ status: 'read' })], {
      readTags: () => ['saved-tag'],
      readReadingStatus: () => 'skimming',
    });

    expect(rows[0]?.tags).toEqual(['saved-tag']);
    expect(rows[0]?.readingStatus).toBe('skimming');
  });
});

describe('filterLibraryRows', () => {
  const rows = [
    row({ id: 'a', readingStatus: 'unread', tags: ['ML', 'review'] }),
    row({ id: 'b', readingStatus: 'read', tags: ['ml'] }),
    row({ id: 'c', readingStatus: 'read', tags: ['methods'] }),
  ];

  it('composes status and case-insensitive tag filters', () => {
    expect(filterLibraryRows(rows, { readingStatus: 'read' }).map((entry) => entry.id)).toEqual([
      'b',
      'c',
    ]);
    expect(filterLibraryRows(rows, { tag: 'ml' }).map((entry) => entry.id)).toEqual(['a', 'b']);

    expect(
      filterLibraryRows(rows, { readingStatus: 'read', tag: 'ml' }).map((entry) => entry.id),
    ).toEqual(['b']);
  });

  it('treats null filters as no filter', () => {
    expect(filterLibraryRows(rows, { readingStatus: null, tag: null })).toHaveLength(3);
  });
});

describe('defaultSortOrder', () => {
  it('descends for every key except title', () => {
    expect(defaultSortOrder('lastRead')).toBe('desc');
    expect(defaultSortOrder('added')).toBe('desc');
    expect(defaultSortOrder('year')).toBe('desc');
    expect(defaultSortOrder('title')).toBe('asc');
  });
});

describe('sortLibraryRows', () => {
  const rows = [
    row({ id: 'old', title: 'Zebra', year: 2019, addedAt: '2026-01-01T00:00:00.000Z' }),
    row({ id: 'new', title: 'apple', year: null, addedAt: '2026-03-01T00:00:00.000Z' }),
    row({ id: 'mid', title: 'Mango', year: 2021, addedAt: '2026-02-01T00:00:00.000Z' }),
  ];

  it('sorts added and title with the requested direction', () => {
    expect(sortLibraryRows(rows, 'added', 'desc').map((entry) => entry.id)).toEqual([
      'new',
      'mid',
      'old',
    ]);
    expect(sortLibraryRows(rows, 'title', 'asc').map((entry) => entry.id)).toEqual([
      'new',
      'mid',
      'old',
    ]);
  });

  it('keeps missing years last in both directions', () => {
    expect(sortLibraryRows(rows, 'year', 'desc').map((entry) => entry.id)).toEqual([
      'mid',
      'old',
      'new',
    ]);
    expect(sortLibraryRows(rows, 'year', 'asc').map((entry) => entry.id)).toEqual([
      'old',
      'mid',
      'new',
    ]);
  });

  it('sorts by last read and keeps never-read rows last in both directions', () => {
    const read = [
      row({ id: 'recent', lastReadAt: '2026-03-05T10:00:00.000Z' }),
      row({ id: 'old', lastReadAt: '2026-01-05T10:00:00.000Z' }),
      row({ id: 'never', lastReadAt: null }),
    ];

    expect(sortLibraryRows(read, 'lastRead', 'desc').map((entry) => entry.id)).toEqual([
      'recent',
      'old',
      'never',
    ]);
    expect(sortLibraryRows(read, 'lastRead', 'asc').map((entry) => entry.id)).toEqual([
      'old',
      'recent',
      'never',
    ]);
  });

  it('does not mutate the input', () => {
    const before = rows.map((entry) => entry.id);
    sortLibraryRows(rows, 'title', 'asc');
    expect(rows.map((entry) => entry.id)).toEqual(before);
  });
});

describe('visibleRowRange', () => {
  it('returns an empty window for an empty list', () => {
    expect(visibleRowRange({ scrollTop: 0, viewportHeight: 600, rowHeight: 64, total: 0 })).toEqual(
      {
        start: 0,
        end: 0,
        offset: 0,
        totalHeight: 0,
      },
    );
  });

  it('keeps the mounted window bounded for 2,000 rows', () => {
    const total = 2000;
    const viewportHeight = 600;
    let largest = 0;

    for (let scrollTop = 0; scrollTop <= total * LIBRARY_ROW_HEIGHT; scrollTop += 37) {
      const window = visibleRowRange({
        scrollTop,
        viewportHeight,
        rowHeight: LIBRARY_ROW_HEIGHT,
        total,
        overscan: LIBRARY_OVERSCAN,
      });

      const mounted = window.end - window.start;
      largest = Math.max(largest, mounted);

      expect(window.start).toBeGreaterThanOrEqual(0);
      expect(window.end).toBeLessThanOrEqual(total);
      expect(window.start).toBeLessThanOrEqual(window.end);
      expect(window.totalHeight).toBe(total * LIBRARY_ROW_HEIGHT);
    }

    // ceil(600 / 64) = 10 visible rows, plus 5 on each side: 20 at most.
    expect(largest).toBe(20);
    expect(largest).toBeLessThan(50);
  });

  it('positions the spacer and clamp at the edges', () => {
    const input = {
      viewportHeight: 600,
      rowHeight: LIBRARY_ROW_HEIGHT,
      total: 2000,
      overscan: LIBRARY_OVERSCAN,
    };

    const top = visibleRowRange({ ...input, scrollTop: 0 });
    expect(top.start).toBe(0);
    expect(top.end).toBe(15);
    expect(top.offset).toBe(0);

    const middle = visibleRowRange({ ...input, scrollTop: 500 * LIBRARY_ROW_HEIGHT });
    expect(middle.start).toBe(495);
    expect(middle.end).toBe(515);
    expect(middle.offset).toBe(495 * LIBRARY_ROW_HEIGHT);

    const bottom = visibleRowRange({
      ...input,
      scrollTop: 2000 * LIBRARY_ROW_HEIGHT,
    });
    expect(bottom.end).toBe(2000);
  });

  it('resolves degenerate geometry deterministically', () => {
    const window = visibleRowRange({
      scrollTop: Number.NaN,
      viewportHeight: -10,
      rowHeight: 0,
      total: 3,
      overscan: Number.NaN,
    });

    expect(window.start).toBe(0);
    expect(window.end).toBeGreaterThanOrEqual(1);
    expect(window.end).toBeLessThanOrEqual(3);
  });
});

describe('settledRowScrollTop', () => {
  const GEOMETRY = {
    viewportHeight: 600,
    rowHeight: LIBRARY_ROW_HEIGHT,
    total: 2000,
    overscan: LIBRARY_OVERSCAN,
  };

  it.each([
    // [previous, next, expected, why]
    [0, 0, 0, 'identical offset'],
    [0, 32, 0, 'inside the first window keeps the old offset'],
    [0, LIBRARY_ROW_HEIGHT, 64, 'a new row enters the window'],
    [1000, 1020, 1000, 'still the same rows'],
    [1000, 1400, 1400, 'the window moves'],
    [Number.NaN, 640, 640, 'a malformed previous offset is treated as 0'],
    [640, Number.NaN, 0, 'a malformed next offset is treated as the top'],
    [-10, 20, 0, 'negative offsets clamp to 0'],
  ])('previous %s, next %s -> %s (%s)', (previous, next, expected) => {
    expect(settledRowScrollTop({ ...GEOMETRY, previous, next })).toBe(expected);
  });

  it('stores nothing for an empty list', () => {
    expect(settledRowScrollTop({ ...GEOMETRY, total: 0, previous: 100, next: 900 })).toBe(100);
  });

  it('uses the overscan the window is rendered with', () => {
    expect(settledRowScrollTop({ ...GEOMETRY, overscan: 0, previous: 0, next: 64 })).toBe(64);
  });
});

describe('scopeSourcesToProject', () => {
  const sources = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];

  it('returns every paper for All projects', () => {
    expect(scopeSourcesToProject(sources, null, null, 'ready')).toBe(sources);
  });

  it('filters with the member set once it is ready', () => {
    expect(scopeSourcesToProject(sources, 'prj-1', new Set(['b']), 'ready')).toEqual([{ id: 'b' }]);
  });

  // Regression: a project switch kept the previous scope briefly (All projects)
  // while membership loaded, so the whole library flashed under the new name.
  it('keeps the previous member set while the next one loads', () => {
    expect(scopeSourcesToProject(sources, 'prj-2', new Set(['a', 'c']), 'loading')).toEqual([
      { id: 'a' },
      { id: 'c' },
    ]);
  });

  it('shows nothing while loading with no previous set', () => {
    expect(scopeSourcesToProject(sources, 'prj-1', null, 'loading')).toEqual([]);
  });

  // Regression: a failed membership read fell back to every paper in the
  // library while the project name still said otherwise.
  it('shows no papers when the membership read failed', () => {
    expect(scopeSourcesToProject(sources, 'prj-1', new Set(['a']), 'failed')).toEqual([]);
    expect(scopeSourcesToProject(sources, 'prj-1', null, 'failed')).toEqual([]);
  });
});

describe('nextRowIndex', () => {
  it('moves within the list and selects the first row from none', () => {
    expect(nextRowIndex(-1, 1, 3)).toBe(0);
    expect(nextRowIndex(0, 1, 3)).toBe(1);
    expect(nextRowIndex(2, 1, 3)).toBe(2);
    expect(nextRowIndex(0, -1, 3)).toBe(0);
    expect(nextRowIndex(1, -1, 3)).toBe(0);
    expect(nextRowIndex(0, 1, 0)).toBe(-1);
  });
});

describe('libraryCommand', () => {
  const none = { focusedRowId: null, selectedId: null, controlFocused: false } as const;

  it('acts on the focused row even when nothing is selected', () => {
    // Escape closes the inspector and clears the selection; the first row still
    // holds the tab stop, so Enter and `x` must use it.
    const focused = { ...none, focusedRowId: 'src-1' };
    expect(libraryCommand({ ...focused, key: 'Enter' })).toEqual({ kind: 'open', id: 'src-1' });
    expect(libraryCommand({ ...focused, key: 'o' })).toEqual({ kind: 'open', id: 'src-1' });
    expect(libraryCommand({ ...focused, key: 'x' })).toEqual({ kind: 'check', id: 'src-1' });
    expect(libraryCommand({ ...focused, key: 'j' })).toEqual({
      kind: 'move',
      from: 'src-1',
      delta: 1,
    });
  });

  it('prefers the focused row over the selection and falls back to it', () => {
    const both = {
      key: 'Enter',
      focusedRowId: 'src-2',
      selectedId: 'src-1',
      controlFocused: false,
    };
    expect(libraryCommand(both)).toEqual({ kind: 'open', id: 'src-2' });
    expect(libraryCommand({ ...both, focusedRowId: null })).toEqual({ kind: 'open', id: 'src-1' });
  });

  it('leaves Enter and `o` to a focused row control', () => {
    const control = { focusedRowId: 'src-1', selectedId: 'src-1', controlFocused: true };
    expect(libraryCommand({ ...control, key: 'Enter' })).toEqual({ kind: 'none' });
    expect(libraryCommand({ ...control, key: 'o' })).toEqual({ kind: 'none' });
    // j/k and `x` belong to the list whatever control holds the focus.
    expect(libraryCommand({ ...control, key: 'x' })).toEqual({ kind: 'check', id: 'src-1' });
    expect(libraryCommand({ ...control, key: 'j' })).toEqual({
      kind: 'move',
      from: 'src-1',
      delta: 1,
    });
  });

  it('ignores the list keys when no row applies', () => {
    expect(libraryCommand({ ...none, key: 'Enter' })).toEqual({ kind: 'none' });
    expect(libraryCommand({ ...none, key: 'o' })).toEqual({ kind: 'none' });
    expect(libraryCommand({ ...none, key: 'x' })).toEqual({ kind: 'none' });
    expect(libraryCommand({ ...none, key: 'j' })).toEqual({ kind: 'move', from: null, delta: 1 });
    expect(libraryCommand({ ...none, key: 'Escape' })).toEqual({ kind: 'none' });
  });
});

describe('skeletonRowCount', () => {
  it('fills the viewport in whole rows', () => {
    // 640px of scrollport at 64px a row is ten rows.
    expect(skeletonRowCount(640)).toBe(10);
    expect(skeletonRowCount(1)).toBe(3);
  });

  it('bounds a huge and a degenerate viewport', () => {
    expect(skeletonRowCount(10_000)).toBe(12);
    expect(skeletonRowCount(0)).toBe(10);
    expect(skeletonRowCount(Number.NaN)).toBe(10);
    expect(skeletonRowCount(-80)).toBe(10);
  });
});
