import { describe, expect, it } from 'vitest';
import {
  backlinkRowsForSource,
  noteRefForInsert,
  noteRefId,
  noteRefSourceFor,
  noteRefSourcesFor,
  normalizeNoteRefLocator,
  parseNoteRefMarker,
  refsFromNoteBody,
  type NoteRefSource,
  type NoteRefsForNote,
} from '../../../src/lib/anchor/noteRef';
import type { Source } from '../../../src/lib/db/types';

const OKAFOR: NoteRefSource = { id: 'src-001', citeKey: 'okafor2024sparse' };
const VASWANI: NoteRefSource = { id: 'src-002', citeKey: 'vaswani2017attention' };
const SOURCES = [OKAFOR, VASWANI];

describe('parseNoteRefMarker', () => {
  it.each([
    ['[@key]', { citeKey: 'key', locator: null }],
    ['[@key, p. 12]', { citeKey: 'key', locator: 'p. 12' }],
    ['  [@key, 12]  ', { citeKey: 'key', locator: 'p. 12' }],
    ['[@key, pp. 12-14]', { citeKey: 'key', locator: 'pp. 12-14' }],
    ['[@key, Section 3]', { citeKey: 'key', locator: 'Section 3' }],
    ['[@key, ]', { citeKey: 'key', locator: null }],
  ])('parses %j', (text, expected) => {
    expect(parseNoteRefMarker(text)).toEqual(expected);
  });

  it.each(['key', '[@]', '[@ key]', '[@key', '@key]', '[key]', '[@key, p. 4] tail'])(
    'rejects %j',
    (text) => {
      expect(parseNoteRefMarker(text)).toBeNull();
    },
  );
});

describe('normalizeNoteRefLocator', () => {
  it.each([
    [null, null],
    [undefined, null],
    ['', null],
    ['   ', null],
    ['12', 'p. 12'],
    ['12-14', 'p. 12-14'],
    ['p.12', 'p. 12'],
    ['P. 12', 'p. 12'],
    ['pp. 12-14', 'pp. 12-14'],
    ['PP.12-14', 'pp. 12-14'],
    ['Section 3', 'Section 3'],
  ])('normalizes %j to %j', (input, expected) => {
    expect(normalizeNoteRefLocator(input)).toBe(expected);
  });
});

describe('noteRefForInsert', () => {
  it('builds a source-level ref when the marker has no locator', () => {
    const ref = noteRefForInsert(OKAFOR, '[@okafor2024sparse]', 'note-1');

    expect(ref).toEqual({
      id: noteRefId('note-1', OKAFOR.id, null),
      noteId: 'note-1',
      sourceId: 'src-001',
      kind: 'source',
      citeKey: 'okafor2024sparse',
    });
    expect(ref).not.toHaveProperty('locator');
    expect(ref).not.toHaveProperty('quote');
  });

  it('builds a passage ref with the locator as the quote fallback', () => {
    const ref = noteRefForInsert(OKAFOR, '[@okafor2024sparse, 12]', 'note-1');

    expect(ref).toMatchObject({
      noteId: 'note-1',
      sourceId: 'src-001',
      kind: 'passage',
      locator: 'p. 12',
      quote: 'p. 12',
    });
    expect(ref?.id).toBe(noteRefId('note-1', OKAFOR.id, 'p. 12'));
  });

  it('rejects a mismatched key and malformed marker', () => {
    expect(noteRefForInsert(OKAFOR, '[@vaswani2017attention]')).toBeNull();
    expect(noteRefForInsert(OKAFOR, 'not a marker')).toBeNull();
  });
});

describe('refsFromNoteBody', () => {
  it('returns refs in reading order, skipping unknown keys', () => {
    const refs = refsFromNoteBody(
      'First [@vaswani2017attention], then [@okafor2024sparse, p. 4], then [@missing].',
      SOURCES,
      'note-1',
    );

    expect(refs.map((ref) => ref.sourceId)).toEqual(['src-002', 'src-001']);
    expect(refs.map((ref) => ref.kind)).toEqual(['source', 'passage']);
  });

  it('dedupes the same source and locator but keeps distinct locators', () => {
    const refs = refsFromNoteBody(
      [
        '[@okafor2024sparse]',
        '[@okafor2024sparse]',
        '[@okafor2024sparse, p. 4]',
        '[@okafor2024sparse, p. 4]',
        '[@okafor2024sparse, p. 9]',
      ].join(' and '),
      SOURCES,
      'note-1',
    );

    expect(refs.map((ref) => ref.locator ?? null)).toEqual([null, 'p. 4', 'p. 9']);
  });

  it('returns nothing for a body without markers or without known sources', () => {
    expect(refsFromNoteBody('Plain prose.', SOURCES)).toEqual([]);
    expect(refsFromNoteBody('[@unknown2020]', SOURCES)).toEqual([]);
  });
});

describe('backlinkRowsForSource', () => {
  const notes: NoteRefsForNote[] = [
    {
      noteId: 'note-new',
      noteTitle: 'Newer note',
      refs: [
        { ...sourceRef('note-new', OKAFOR, null), kind: 'source' },
        { ...sourceRef('note-new', OKAFOR, 'p. 4'), kind: 'passage' },
      ],
    },
    {
      noteId: 'note-old',
      noteTitle: 'Older note',
      refs: [{ ...sourceRef('note-old', OKAFOR, null), kind: 'source' }],
    },
    {
      noteId: 'note-other',
      noteTitle: 'Other paper',
      refs: [{ ...sourceRef('note-other', VASWANI, null), kind: 'source' }],
    },
  ];

  function sourceRef(noteId: string, source: NoteRefSource, locator: string | null) {
    return {
      id: noteRefId(noteId, source.id, locator),
      noteId,
      sourceId: source.id,
      citeKey: source.citeKey,
      ...(locator === null ? {} : { locator, quote: locator }),
    };
  }

  it('counts refs per note and reports whether a passage is present', () => {
    expect(backlinkRowsForSource(notes, OKAFOR.id)).toEqual([
      { noteId: 'note-new', noteTitle: 'Newer note', refCount: 2, hasPassage: true },
      { noteId: 'note-old', noteTitle: 'Older note', refCount: 1, hasPassage: false },
    ]);
  });

  it('omits notes that do not reference the source', () => {
    expect(backlinkRowsForSource(notes, 'src-missing')).toEqual([]);
    expect(backlinkRowsForSource(notes, VASWANI.id)).toEqual([
      { noteId: 'note-other', noteTitle: 'Other paper', refCount: 1, hasPassage: false },
    ]);
  });
});

describe('noteRefSourceFor', () => {
  it('derives the same cite key the notes screen uses', () => {
    const source: Source = {
      id: 'src-001',
      title: 'Sparse Routing in Transformer Language Models',
      authors: ['Mira Okafor', 'Tomas Lindqvist'],
      year: 2024,
      venue: 'TMLR',
      status: 'read',
      tags: [],
      kind: 'pdf',
      addedAt: '2026-10-02T09:14:00.000Z',
    };

    expect(noteRefSourceFor(source)).toEqual({
      id: 'src-001',
      citeKey: 'okafor2024sparse',
    });
  });
});

describe('noteRefSourcesFor', () => {
  it('gives two colliding sources distinct keys in repository order', () => {
    const first: Source = {
      id: 'src-001',
      title: 'Sparse Routing in Transformer Language Models',
      authors: ['Mira Okafor'],
      year: 2024,
      venue: 'TMLR',
      status: 'read',
      tags: [],
      kind: 'pdf',
      addedAt: '2026-10-02T09:14:00.000Z',
    };
    const second: Source = { ...first, id: 'src-002' };

    expect(noteRefSourcesFor([first, second])).toEqual([
      { id: 'src-001', citeKey: 'okafor2024sparse' },
      { id: 'src-002', citeKey: 'okafor2024asparse' },
    ]);
  });
});
