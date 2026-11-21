import { describe, expect, it } from 'vitest';
import type { Note, Source } from '../../../src/lib/db/types';
import { createMemoryRepository } from '../../../src/db/memory';
import { seedLibrary } from '../../../src/db/seed';

const source: Source = {
  id: 'src-test',
  title: 'Test paper',
  authors: ['Ada Lovelace'],
  year: 1843,
  venue: 'Notes',
  status: 'queued',
  tags: ['test'],
  kind: 'doi',
  addedAt: '2026-11-21T00:00:00.000Z',
};

describe('memory repository', () => {
  it('is seeded with the shared library fixtures', () => {
    const repo = createMemoryRepository();

    expect(repo.listSources()).toHaveLength(seedLibrary.length);
    expect(repo.getSource('src-001')?.title).toContain('Sparse Routing');
    expect(repo.listNotes().length).toBeGreaterThanOrEqual(2);
  });

  it('adds and updates sources without leaking internal objects', () => {
    const repo = createMemoryRepository({ sources: [] });
    repo.addSource(source);

    const updated = repo.updateSource('src-test', { status: 'reading', progress: 0.5 });
    expect(updated?.status).toBe('reading');

    const listed = repo.getSource('src-test');
    if (listed !== undefined) listed.tags.push('mutated');
    expect(repo.getSource('src-test')?.tags).toEqual(['test']);
  });

  it('saves notes and filters annotations by source', () => {
    const repo = createMemoryRepository({ sources: [], notes: [], annotations: [] });
    const note: Note = {
      id: 'note-test',
      title: 'Scratch',
      body: 'Body',
      sourceIds: [],
      tags: [],
      updatedAt: '2026-11-21T00:00:00.000Z',
    };

    repo.saveNote(note);
    expect(repo.getNote('note-test')?.title).toBe('Scratch');
    expect(repo.deleteNote('note-test')).toBe(true);
    expect(repo.getNote('note-test')).toBeUndefined();
    expect(repo.listAnnotations('src-001')).toEqual([]);
  });
});
