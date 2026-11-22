import { beforeEach, describe, expect, it } from 'vitest';
import {
  backlinksForSourceResultSchema,
  commandResultSchemas,
  noteRefRecordSchema,
  noteRefResultSchema,
  noteRefsListResultSchema,
  noteRefsSyncPayloadSchema,
  passageRefSavePayloadSchema,
  resultSchemaFor,
} from '../../src/services/contracts';
import {
  backlinksForSource,
  getNoteRef,
  listNoteRefs,
  noteRefSourcesForLibrary,
  resetBrowserNoteRefs,
  savePassageRef,
  syncNoteRefs,
} from '../../src/services/noteRefs';
import { getNote, resetBrowserNotes, updateNote } from '../../src/services/notes';

const PENDING_REF: unknown = {
  id: 'ref-1',
  noteId: 'note-1',
  sourceId: 'src-001',
  citeKey: 'okafor2024sparse',
  locator: 'p. 4',
  quote: 'p. 4',
  page: null,
  anchorId: null,
  createdAt: '2026-11-21T10:00:00.000Z',
  anchor: null,
};

const COMMANDS = [
  'note_refs_sync',
  'note_refs_list',
  'note_refs_get',
  'passage_ref_save',
  'backlinks_for_source',
] as const;

describe('note reference contracts', () => {
  it('registers a result schema for every note-ref command', () => {
    for (const command of COMMANDS) {
      expect(resultSchemaFor(command), command).toBeDefined();
      expect(commandResultSchemas).toHaveProperty(command);
    }
  });

  it('parses a pending passage ref with a null page and anchor', () => {
    const parsed = noteRefRecordSchema.parse(PENDING_REF);

    expect(parsed.page).toBeNull();
    expect(parsed.anchorId).toBeNull();
    expect(parsed.locator).toBe('p. 4');
    expect(parsed.quote).toBe('p. 4');
  });

  it.each([
    ['a missing id', { ...(PENDING_REF as object), id: undefined }],
    ['a numeric noteId', { ...(PENDING_REF as object), noteId: 3 }],
    ['a numeric quote', { ...(PENDING_REF as object), quote: 4 }],
    ['a fractional page', { ...(PENDING_REF as object), page: 1.5 }],
    ['a numeric anchorId', { ...(PENDING_REF as object), anchorId: 7 }],
    ['an empty createdAt', { ...(PENDING_REF as object), createdAt: '' }],
  ])('rejects a ref with %s', (_label, value) => {
    expect(noteRefRecordSchema.safeParse(value).success).toBe(false);
  });

  it('parses the list and single-ref results', () => {
    expect(noteRefsListResultSchema.parse({ refs: [PENDING_REF] }).refs).toHaveLength(1);
    expect(noteRefsListResultSchema.safeParse({ refs: 'nope' }).success).toBe(false);
    expect(noteRefResultSchema.parse({ noteRef: PENDING_REF })).toEqual({ noteRef: PENDING_REF });
    expect(noteRefResultSchema.safeParse({ noteRef: null }).success).toBe(false);
  });

  it('parses the sync payload and rejects what Rust rejects', () => {
    expect(
      noteRefsSyncPayloadSchema.parse({
        noteId: 'note-1',
        body: '# Note\n\n[@okafor2024sparse]',
        citeKeys: ['okafor2024sparse'],
      }),
    ).toMatchObject({ noteId: 'note-1' });

    expect(
      noteRefsSyncPayloadSchema.safeParse({ noteId: ' ', body: '', citeKeys: [] }).success,
    ).toBe(false);
    expect(
      noteRefsSyncPayloadSchema.safeParse({ noteId: 'note-1', body: '', citeKeys: [''] }).success,
    ).toBe(false);
  });

  it('parses the passage payload and applies the quote cap', () => {
    expect(
      passageRefSavePayloadSchema.parse({
        noteId: 'note-1',
        sourceId: 'src-001',
        quote: 'Routing is stable.',
        locator: 'p. 4',
      }),
    ).toMatchObject({ quote: 'Routing is stable.', locator: 'p. 4' });

    expect(
      passageRefSavePayloadSchema.safeParse({
        noteId: 'note-1',
        sourceId: 'src-001',
        quote: 'q'.repeat(401),
      }).success,
    ).toBe(false);
    expect(
      passageRefSavePayloadSchema.safeParse({
        noteId: 'note-1',
        sourceId: 'src-001',
        quote: '   ',
      }).success,
    ).toBe(false);
  });

  it('parses the backlinks result', () => {
    const result = {
      backlinks: [{ noteId: 'note-1', noteTitle: 'A note', refCount: 2, hasPassage: true }],
    };
    expect(backlinksForSourceResultSchema.parse(result)).toEqual(result);
    expect(
      backlinksForSourceResultSchema.safeParse({
        backlinks: [{ ...result.backlinks[0], refCount: -1 }],
      }).success,
    ).toBe(false);
  });
});

describe('browser note references', () => {
  beforeEach(() => {
    resetBrowserNotes();
    resetBrowserNoteRefs();
  });

  it('syncs and lists refs in reading order, skipping unknown keys', async () => {
    const note = await getNote('note-001');
    const sources = noteRefSourcesForLibrary();
    const body = `${note.body}\n\nA passage [@okafor2024sparse, p. 4] and [@missing2020].`;

    await updateNote({ id: note.id, title: note.title, body });
    const synced = await syncNoteRefs(note.id, body, sources);

    expect(synced.map((ref) => ref.citeKey)).toEqual([
      'okafor2024sparse',
      'fedus2022switch',
      'okafor2024sparse',
    ]);
    expect(synced[0]?.locator).toBeNull();
    expect(synced[2]?.locator).toBe('p. 4');
    expect(synced[2]?.anchorId).toBeNull();
    expect(synced[2]?.page).toBeNull();
    expect((await listNoteRefs(note.id, sources)).map((ref) => ref.id)).toEqual(
      synced.map((ref) => ref.id),
    );
    expect(synced.some((ref) => ref.citeKey === 'missing2020')).toBe(false);
  });

  it('replaces refs on the next sync instead of appending them', async () => {
    const note = await getNote('note-001');
    const sources = noteRefSourcesForLibrary();
    const body = '[# Placeholder]';
    await updateNote({ id: note.id, title: note.title, body: `${body}\n\n[@okafor2024sparse]` });
    await syncNoteRefs(note.id, `${body}\n\n[@okafor2024sparse]`, sources);

    const replaced = `${body}\n\nOnly [@fedus2022switch].`;
    await updateNote({ id: note.id, title: note.title, body: replaced });
    const synced = await syncNoteRefs(note.id, replaced, sources);

    expect(synced).toHaveLength(1);
    expect(synced[0]?.citeKey).toBe('fedus2022switch');
    expect(await listNoteRefs(note.id, sources)).toHaveLength(1);
  });

  it('saves a passage quote over the locator fallback and resets cleanly', async () => {
    const note = await getNote('note-001');
    const sources = noteRefSourcesForLibrary();
    const body = `${note.body}\n\nA passage [@okafor2024sparse, p. 4].`;
    await updateNote({ id: note.id, title: note.title, body });
    const synced = await syncNoteRefs(note.id, body, sources);
    const passage = synced.find((ref) => ref.locator === 'p. 4');
    expect(passage).toBeDefined();

    const saved = await savePassageRef({
      noteId: note.id,
      sourceId: 'src-001',
      quote: 'Routing is stable.',
      locator: 'p. 4',
    });
    expect(saved.quote).toBe('Routing is stable.');
    expect(saved.anchorId).toBeNull();

    const listed = await listNoteRefs(note.id, sources);
    expect(listed.find((ref) => ref.id === passage?.id)?.quote).toBe('Routing is stable.');

    resetBrowserNoteRefs();
    const reverted = await listNoteRefs(note.id, sources);
    expect(reverted.find((ref) => ref.id === passage?.id)?.quote).toBe('p. 4');
  });

  it('finds one ref by id and reports a missing one', async () => {
    const note = await getNote('note-001');
    const sources = noteRefSourcesForLibrary();
    const body = `${note.body}\n\nA passage [@okafor2024sparse, p. 4].`;
    await updateNote({ id: note.id, title: note.title, body });
    const synced = await syncNoteRefs(note.id, body, sources);
    const passage = synced.find((ref) => ref.locator === 'p. 4');

    const found = await getNoteRef(passage?.id ?? '');
    expect(found.noteId).toBe('note-001');
    await expect(getNoteRef('missing-ref')).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
  });

  it('derives browser backlinks from the same refs', async () => {
    const note = await getNote('note-001');
    const sources = noteRefSourcesForLibrary();
    const body = `${note.body}\n\nA passage [@okafor2024sparse, 12].`;
    await updateNote({ id: note.id, title: note.title, body });
    await syncNoteRefs(note.id, body, sources);

    const rows = await backlinksForSource('src-001');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      noteId: 'note-001',
      noteTitle: note.title,
      refCount: 2,
      hasPassage: true,
    });
  });
});
