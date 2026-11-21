import { beforeEach, describe, expect, it } from 'vitest';
import { resetBrowserNoteRefs, backlinksForSource } from '../../../src/services/noteRefs';
import { resetBrowserNotes, getNote, updateNote } from '../../../src/services/notes';

describe('browser backlinks', () => {
  beforeEach(() => {
    resetBrowserNotes();
    resetBrowserNoteRefs();
  });

  it('derives backlinks from the seeded note bodies', async () => {
    const rows = await backlinksForSource('src-001');

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      noteId: 'note-001',
      noteTitle: 'Routing stability depends on the auxiliary loss',
      refCount: 1,
      hasPassage: false,
    });
  });

  it('counts a passage marker and reports hasPassage', async () => {
    const note = await getNote('note-001');
    await updateNote({
      id: note.id,
      title: note.title,
      body: `${note.body}\n\nA passage [@okafor2024sparse, p. 4].`,
    });

    const rows = await backlinksForSource('src-001');

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ noteId: 'note-001', refCount: 2, hasPassage: true });
  });

  it('orders notes by the notes list newest first', async () => {
    const first = await getNote('note-001');
    const second = await getNote('note-002');

    await updateNote({
      id: first.id,
      title: first.title,
      body: `${first.body} [@okafor2024sparse, p. 4]`,
    });
    // The browser store keeps updatedAt strictly increasing per note, but two
    // different notes saved in one millisecond share it; a short pause makes
    // the intended ordering explicit.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await updateNote({
      id: second.id,
      title: second.title,
      body: `${second.body} [@okafor2024sparse, p. 9]`,
    });

    const rows = await backlinksForSource('src-001');

    expect(rows.map((row) => row.noteId)).toEqual(['note-002', 'note-001']);
  });

  it('returns an empty list for a source nothing cites', async () => {
    expect(await backlinksForSource('src-006')).toEqual([]);
  });
});
