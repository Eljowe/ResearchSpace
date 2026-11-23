import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LIBRARY_VIEW,
  readLibraryView,
  withLibraryView,
  type LibraryView,
} from '../../../src/features/library/libraryView';

function params(entries: Record<string, string>): URLSearchParams {
  return new URLSearchParams(entries);
}

describe('readLibraryView', () => {
  it('returns the defaults for an empty query', () => {
    expect(readLibraryView(new URLSearchParams())).toEqual(DEFAULT_LIBRARY_VIEW);
  });

  const validCases: Array<[string, Record<string, string>, Partial<LibraryView>]> = [
    ['sort added', { sort: 'added' }, { sort: 'added', order: 'desc' }],
    ['sort title', { sort: 'title' }, { sort: 'title', order: 'asc' }],
    ['sort year', { sort: 'year' }, { sort: 'year', order: 'desc' }],
    ['status all', { status: 'all' }, { status: 'all' }],
    ['status unread', { status: 'unread' }, { status: 'unread' }],
    ['status skimming', { status: 'skimming' }, { status: 'skimming' }],
    ['status read', { status: 'read' }, { status: 'read' }],
    ['a trimmed tag', { tag: '  nlp  ' }, { tag: 'nlp' }],
    ['a selected id', { sel: 'src-001' }, { selectedId: 'src-001' }],
  ];

  for (const [label, query, expected] of validCases) {
    it(`reads ${label}`, () => {
      expect(readLibraryView(params(query))).toEqual({ ...DEFAULT_LIBRARY_VIEW, ...expected });
    });
  }

  const invalidCases: Array<[string, Record<string, string>]> = [
    ['sort', { sort: 'recent' }],
    ['status', { status: 'reading' }],
    ['blank tag', { tag: '   ' }],
    ['over-long tag', { tag: 'x'.repeat(121) }],
    ['id with a separator', { sel: '../etc/passwd' }],
    ['over-long id', { sel: 'a'.repeat(65) }],
  ];

  for (const [label, query] of invalidCases) {
    it(`falls back for an invalid ${label}`, () => {
      expect(readLibraryView(params(query))).toEqual(DEFAULT_LIBRARY_VIEW);
    });
  }

  it('falls back per field and keeps the valid neighbours', () => {
    const view = readLibraryView(
      new URLSearchParams({ sort: 'title', status: 'nope', tag: 'ml', sel: 'a b' }),
    );

    expect(view).toEqual({
      ...DEFAULT_LIBRARY_VIEW,
      sort: 'title',
      order: 'asc',
      tag: 'ml',
    });
  });
});

describe('withLibraryView', () => {
  it('omits every default value', () => {
    expect(withLibraryView(new URLSearchParams(), DEFAULT_LIBRARY_VIEW).toString()).toBe('');
  });

  it('preserves an unrelated parameter', () => {
    const view: LibraryView = {
      sort: 'title',
      order: 'asc',
      status: 'read',
      tag: 'nlp',
      selectedId: 'src-001',
    };

    const next = withLibraryView(new URLSearchParams({ ref: 'note-7' }), view);

    expect(next.get('ref')).toBe('note-7');
    expect(next.get('sort')).toBe('title');
    expect(next.get('status')).toBe('read');
    expect(next.get('tag')).toBe('nlp');
    expect(next.get('sel')).toBe('src-001');
  });

  it('drops its own stale keys before writing the new view', () => {
    const next = withLibraryView(
      new URLSearchParams({ sort: 'year', tag: 'old', sel: 'src-002' }),
      DEFAULT_LIBRARY_VIEW,
    );

    expect(next.toString()).toBe('');
  });

  const roundTripCases: LibraryView[] = [
    DEFAULT_LIBRARY_VIEW,
    { sort: 'title', order: 'asc', status: 'all', tag: null, selectedId: null },
    { sort: 'year', order: 'desc', status: 'skimming', tag: 'ml', selectedId: null },
    { sort: 'added', order: 'desc', status: 'read', tag: null, selectedId: 'src-001' },
  ];

  for (const view of roundTripCases) {
    it(`round-trips ${view.sort}/${view.status}/${view.tag ?? 'no tag'}`, () => {
      const written = withLibraryView(new URLSearchParams(), view);
      expect(readLibraryView(written)).toEqual(view);
    });
  }
});
