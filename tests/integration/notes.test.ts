import { beforeEach, describe, expect, it } from 'vitest';
import {
  commandResultSchemas,
  NOTE_BODY_MAX_LENGTH,
  NOTE_TITLE_MAX_LENGTH,
  noteSchema,
  notesCreatePayloadSchema,
  notesCreateResultSchema,
  notesDeletePayloadSchema,
  notesDeleteResultSchema,
  notesGetPayloadSchema,
  notesGetResultSchema,
  notesListResultSchema,
  notesUpdatePayloadSchema,
  notesUpdateResultSchema,
  resultSchemaFor,
} from '../../src/services/contracts';
import {
  createNote,
  deleteNote,
  getNote,
  listNotes,
  resetBrowserNotes,
  updateNote,
} from '../../src/services/notes';

const NOTE: unknown = {
  id: 'note-1',
  title: 'Routing stability',
  body: '# Routing stability\n\nBody [@okafor2024sparse]',
  updatedAt: '2026-11-21T10:00:00.000Z',
};

describe('notes command contracts', () => {
  const COMMANDS = ['notes_list', 'notes_get', 'notes_create', 'notes_update', 'notes_delete'];

  it('registers a result schema for every notes command', () => {
    for (const command of COMMANDS) {
      expect(resultSchemaFor(command), command).toBeDefined();
      expect(commandResultSchemas).toHaveProperty(command);
    }
  });

  it('parses a note row, including a null title', () => {
    expect(noteSchema.parse(NOTE)).toEqual(NOTE);
    expect(noteSchema.parse({ ...(NOTE as object), title: null })).toMatchObject({ title: null });
  });

  it.each([
    ['a missing id', { ...(NOTE as object), id: undefined }],
    ['an empty id', { ...(NOTE as object), id: '' }],
    ['a numeric body', { ...(NOTE as object), body: 42 }],
    ['a numeric updatedAt', { ...(NOTE as object), updatedAt: 1 }],
    ['an empty updatedAt', { ...(NOTE as object), updatedAt: '' }],
    ['an over-long title', { ...(NOTE as object), title: 't'.repeat(NOTE_TITLE_MAX_LENGTH + 1) }],
    ['an over-long body', { ...(NOTE as object), body: 'b'.repeat(NOTE_BODY_MAX_LENGTH + 1) }],
  ])('rejects a note row with %s', (_label, value) => {
    expect(noteSchema.safeParse(value).success).toBe(false);
  });

  it('parses the list, get and create results', () => {
    expect(notesListResultSchema.parse({ notes: [NOTE] }).notes).toHaveLength(1);
    expect(notesListResultSchema.safeParse({ notes: 'nope' }).success).toBe(false);

    expect(notesGetResultSchema.parse({ note: NOTE })).toEqual({ note: NOTE });
    expect(notesGetResultSchema.safeParse({ note: null }).success).toBe(false);

    expect(notesCreateResultSchema.parse({ note: NOTE })).toEqual({ note: NOTE });
  });

  it('parses the update and delete results', () => {
    expect(notesUpdateResultSchema.parse({ note: NOTE })).toEqual({ note: NOTE });
    expect(notesDeleteResultSchema.parse({ id: 'note-1' })).toEqual({ id: 'note-1' });
    expect(notesDeleteResultSchema.safeParse({ id: '' }).success).toBe(false);
  });

  it('parses payloads and rejects what Rust rejects', () => {
    expect(notesGetPayloadSchema.parse({ id: 'note-1' })).toEqual({ id: 'note-1' });
    expect(notesGetPayloadSchema.safeParse({ id: '' }).success).toBe(false);
    expect(notesGetPayloadSchema.safeParse({ id: '   ' }).success).toBe(false);

    expect(notesCreatePayloadSchema.parse({})).toEqual({});
    expect(notesCreatePayloadSchema.parse({ title: 'Draft' })).toEqual({ title: 'Draft' });
    expect(
      notesCreatePayloadSchema.safeParse({ title: 't'.repeat(NOTE_TITLE_MAX_LENGTH + 1) }).success,
    ).toBe(false);

    expect(notesUpdatePayloadSchema.parse({ id: 'note-1', title: null, body: '' })).toEqual({
      id: 'note-1',
      title: null,
      body: '',
    });
    expect(notesUpdatePayloadSchema.safeParse({ id: 'note-1', title: 3, body: '' }).success).toBe(
      false,
    );

    expect(notesDeletePayloadSchema.parse({ id: 'note-1' })).toEqual({ id: 'note-1' });
    expect(notesDeletePayloadSchema.safeParse({}).success).toBe(false);
  });
});

describe('browser notes fallback', () => {
  beforeEach(() => {
    resetBrowserNotes();
  });

  it('lists the seeded notes newest first', async () => {
    const notes = await listNotes();

    expect(notes.map((note) => note.id)).toEqual(['note-001', 'note-002']);
    expect(notes[0]?.updatedAt).toBe('2026-11-19T14:12:00.000Z');
  });

  it('reads one note and maps a missing or blank id to a typed error', async () => {
    const note = await getNote('note-001');
    expect(note.title).toBe('Routing stability depends on the auxiliary loss');
    expect(note.body).toContain('[@okafor2024sparse]');

    await expect(getNote('missing')).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
    await expect(getNote('  ')).rejects.toMatchObject({ code: 'E_VALIDATION' });
  });

  it('creates a note that reads back', async () => {
    const created = await createNote({ title: 'Draft', body: '# Draft\n\nHello' });

    expect(created.id.length).toBeGreaterThan(0);
    expect(created.title).toBe('Draft');
    expect(created.body).toBe('# Draft\n\nHello');
    expect(Number.isNaN(Date.parse(created.updatedAt))).toBe(false);
    expect(await getNote(created.id)).toEqual(created);
    expect((await listNotes()).some((note) => note.id === created.id)).toBe(true);
  });

  it('creates an untitled note when the input is empty', async () => {
    const created = await createNote();

    expect(created.title).toBe('');
    expect(created.body).toBe('');
  });

  it('updates the title and body and bumps updatedAt', async () => {
    const created = await createNote({ title: '', body: 'first draft' });
    const updated = await updateNote({ id: created.id, title: 'Second', body: 'second draft' });

    expect(updated.title).toBe('Second');
    expect(updated.body).toBe('second draft');
    expect(updated.updatedAt > created.updatedAt).toBe(true);
    expect(await getNote(created.id)).toEqual(updated);
  });

  it('keeps updatedAt strictly increasing across rapid saves', async () => {
    const created = await createNote({ title: 'Rapid', body: 'a' });

    const first = await updateNote({ id: created.id, title: 'Rapid', body: 'b' });
    const second = await updateNote({ id: created.id, title: 'Rapid', body: 'c' });

    expect(first.updatedAt > created.updatedAt).toBe(true);
    expect(second.updatedAt > first.updatedAt).toBe(true);
  });

  it('stores a null title as an empty string', async () => {
    const created = await createNote({ title: 'Named', body: '' });
    const updated = await updateNote({ id: created.id, title: null, body: '' });

    expect(updated.title).toBe('');
    expect(await getNote(created.id)).toEqual(updated);
  });

  it('rejects over-long fields before writing anything', async () => {
    const created = await createNote({ title: 'Short', body: 'kept' });

    await expect(
      updateNote({ id: created.id, title: 't'.repeat(NOTE_TITLE_MAX_LENGTH + 1), body: 'kept' }),
    ).rejects.toMatchObject({ code: 'E_VALIDATION' });
    await expect(
      updateNote({ id: created.id, title: 'Short', body: 'b'.repeat(NOTE_BODY_MAX_LENGTH + 1) }),
    ).rejects.toMatchObject({ code: 'E_VALIDATION' });
    await expect(createNote({ body: 'b'.repeat(NOTE_BODY_MAX_LENGTH + 1) })).rejects.toMatchObject({
      code: 'E_VALIDATION',
    });

    const unchanged = await getNote(created.id);
    expect(unchanged.title).toBe('Short');
    expect(unchanged.body).toBe('kept');
  });

  it('reports a missing note for update and delete', async () => {
    await expect(updateNote({ id: 'missing', title: 'x', body: '' })).rejects.toMatchObject({
      code: 'E_NOT_FOUND',
    });
    await expect(deleteNote('missing')).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
    await expect(deleteNote('')).rejects.toMatchObject({ code: 'E_VALIDATION' });
  });

  it('deletes a note and hides it from every read', async () => {
    const created = await createNote({ title: 'Doomed', body: 'text' });

    expect(await deleteNote(created.id)).toBe(created.id);
    expect((await listNotes()).some((note) => note.id === created.id)).toBe(false);
    await expect(getNote(created.id)).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
    await expect(deleteNote(created.id)).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
  });

  it('restores the committed seed', async () => {
    const created = await createNote({ title: 'Temporary', body: '' });
    await deleteNote('note-001');
    expect((await listNotes()).length).toBe(2);

    resetBrowserNotes();

    const notes = await listNotes();
    expect(notes.map((note) => note.id)).toEqual(['note-001', 'note-002']);
    expect(notes.some((note) => note.id === created.id)).toBe(false);
    expect(notes[0]?.updatedAt).toBe('2026-11-19T14:12:00.000Z');
    expect(notes[1]?.title).toBe('Reading list for retrieval chapter');
  });
});
