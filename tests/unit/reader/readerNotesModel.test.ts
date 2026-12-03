import { describe, expect, it } from 'vitest';
import type { NoteRefSource } from '../../../src/lib/anchor/noteRef';
import type { BacklinkRowRecord, NoteRecord } from '../../../src/services/contracts';
import {
  notesForSource,
  readerNoteSnippet,
  readerNoteTitle,
  readerNotesStatus,
  refSourceForPaper,
  withSourceMarker,
  validateComposer,
} from '../../../src/features/reader/readerNotesModel';

const SOURCE: NoteRefSource = { id: 'src-1', citeKey: 'vaswani2017' };

function note(overrides: Partial<NoteRecord> = {}): NoteRecord {
  return {
    id: 'note-1',
    title: 'Routing notes',
    body: 'The router picks two experts [@vaswani2017].',
    updatedAt: '2026-11-21T10:00:00.000Z',
    ...overrides,
  };
}

function link(overrides: Partial<BacklinkRowRecord> = {}): BacklinkRowRecord {
  return {
    noteId: 'note-1',
    noteTitle: 'Routing notes',
    refCount: 1,
    hasPassage: false,
    ...overrides,
  };
}

describe('notesForSource', () => {
  it('joins backlinks to notes, newest first, and skips missing notes', () => {
    const rows = notesForSource(
      [link(), link({ noteId: 'note-2' }), link({ noteId: 'missing' }), link()],
      [note(), note({ id: 'note-2', updatedAt: '2026-11-22T10:00:00.000Z' })],
    );

    expect(rows.map((row) => row.noteId)).toEqual(['note-2', 'note-1']);
    expect(rows[1]).toMatchObject({ title: 'Routing notes', rawTitle: 'Routing notes' });
  });

  it('shows a note once even when it has several refs to the paper', () => {
    const rows = notesForSource([link({ refCount: 3, hasPassage: true }), link()], [note()]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ refCount: 3, hasPassage: true });
  });

  it('uses the stable placeholder for an untitled note', () => {
    const rows = notesForSource([link()], [note({ title: null, body: '' })]);
    expect(rows[0]).toMatchObject({ title: 'Untitled note', rawTitle: '', snippet: 'Empty note' });
  });
});

describe('readerNoteSnippet', () => {
  const cases: { label: string; body: string; expected: string }[] = [
    { label: 'skips headings', body: '# Methods\nFirst line.', expected: 'First line.' },
    { label: 'strips cite markers', body: 'Quote [@vaswani2017] here.', expected: 'Quote here.' },
    { label: 'takes the first non-empty line', body: '\n\nBody line.', expected: 'Body line.' },
    { label: 'marks an empty body', body: '  \n[@vaswani2017]', expected: 'Empty note' },
    { label: 'marks a heading-only body', body: '# Methods\n## Setup', expected: 'Empty note' },
  ];

  it.each(cases)('$label', ({ body, expected }) => {
    expect(readerNoteSnippet(body)).toBe(expected);
  });

  it('truncates long lines with an ellipsis', () => {
    const snippet = readerNoteSnippet('x'.repeat(120));
    expect(snippet).toHaveLength(90);
    expect(snippet.endsWith('…')).toBe(true);
  });
});

describe('readerNoteTitle', () => {
  it('falls back to the placeholder for blank titles', () => {
    expect(readerNoteTitle('  ')).toBe('Untitled note');
    expect(readerNoteTitle(null)).toBe('Untitled note');
    expect(readerNoteTitle(' Methods ')).toBe('Methods');
  });
});

describe('readerNotesStatus', () => {
  const cases: {
    label: string;
    input: { loading: boolean; error: string | null; count: number };
    expected: string;
  }[] = [
    {
      label: 'loading wins over an error',
      input: { loading: true, error: 'x', count: 2 },
      expected: 'loading',
    },
    {
      label: 'failure beats an empty count',
      input: { loading: false, error: 'x', count: 0 },
      expected: 'failed',
    },
    {
      label: 'no rows is empty',
      input: { loading: false, error: null, count: 0 },
      expected: 'empty',
    },
    {
      label: 'rows are ready',
      input: { loading: false, error: null, count: 3 },
      expected: 'ready',
    },
  ];

  it.each(cases)('$label', ({ input, expected }) => {
    expect(readerNotesStatus(input)).toBe(expected);
  });
});

describe('validateComposer', () => {
  it('requires a body even when a title is present', () => {
    expect(validateComposer({ title: 'Title', body: '   ' })).toEqual({
      ok: false,
      hint: 'Write a note body to save it; a title on its own is not enough.',
    });
  });

  it('accepts a body without a title', () => {
    expect(validateComposer({ title: '', body: 'Body' })).toEqual({ ok: true });
  });
});

describe('refSourceForPaper', () => {
  const cases: {
    label: string;
    overview: { id: string; citeKey: string } | null;
    effectiveSourceId: string;
    expected: NoteRefSource | null;
  }[] = [
    {
      label: 'a matching library row is the paper source',
      overview: { id: 'src-1', citeKey: 'vaswani2017' },
      effectiveSourceId: 'src-1',
      expected: { id: 'src-1', citeKey: 'vaswani2017' },
    },
    {
      label: 'a row for the previous paper is not handed on',
      overview: { id: 'src-1', citeKey: 'vaswani2017' },
      effectiveSourceId: 'src-2',
      expected: null,
    },
    {
      label: 'a missing lookup has no source',
      overview: null,
      effectiveSourceId: 'src-1',
      expected: null,
    },
  ];

  it.each(cases)('$label', ({ overview, effectiveSourceId, expected }) => {
    expect(refSourceForPaper(overview, effectiveSourceId)).toEqual(expected);
  });
});

describe('withSourceMarker', () => {
  it('appends the paper marker when the body does not cite it', () => {
    expect(withSourceMarker('A note.', SOURCE)).toBe('A note.\n\n[@vaswani2017]');
  });

  it('does not duplicate an existing citation, including a page locator', () => {
    expect(withSourceMarker('A note [@vaswani2017, p. 4].', SOURCE)).toBe(
      'A note [@vaswani2017, p. 4].',
    );
  });

  it('returns the body unchanged without a resolved source', () => {
    expect(withSourceMarker('A note.', null)).toBe('A note.');
  });

  it('writes only the marker for an empty body', () => {
    expect(withSourceMarker('  ', SOURCE)).toBe('[@vaswani2017]');
  });
});
