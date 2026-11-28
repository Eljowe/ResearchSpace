import { describe, expect, it } from 'vitest';
import { findNoteProject } from '../../../src/features/notes/noteProjects';
import type { NoteRecord, ProjectRecord } from '../../../src/services/contracts';

function project(id: string, name: string, archivedAt: string | null = null): ProjectRecord {
  return {
    id,
    name,
    sourceCount: 0,
    createdAt: '2026-11-21T10:00:00.000Z',
    updatedAt: '2026-11-21T10:00:00.000Z',
    archivedAt,
  };
}

function note(id: string): NoteRecord {
  return {
    id,
    title: null,
    body: '',
    updatedAt: '2026-11-21T10:00:00.000Z',
  };
}

const THESIS = project('prj-thesis', 'Thesis');
const GRANT = project('prj-grant', 'Grant');
const OLD = project('prj-old', 'Old reading list', '2026-11-01T10:00:00.000Z');

describe('findNoteProject', () => {
  it('returns the project whose list carries the note', async () => {
    const load = async (projectId?: string): Promise<NoteRecord[]> =>
      projectId === GRANT.id ? [note('note-g')] : [note('note-t')];

    await expect(findNoteProject('note-g', [THESIS, GRANT], load)).resolves.toBe(GRANT);
  });

  it('searches archived projects the caller passes in', async () => {
    const load = async (projectId?: string): Promise<NoteRecord[]> =>
      projectId === OLD.id ? [note('note-old')] : [];

    await expect(findNoteProject('note-old', [THESIS, OLD], load)).resolves.toBe(OLD);
  });

  it('returns null when no project owns the note', async () => {
    const load = async (): Promise<NoteRecord[]> => [note('note-other')];

    await expect(findNoteProject('note-missing', [THESIS, GRANT], load)).resolves.toBeNull();
  });

  it('stops at the first match instead of scanning every project', async () => {
    const asked: Array<string | undefined> = [];
    const load = async (projectId?: string): Promise<NoteRecord[]> => {
      asked.push(projectId);
      return [note('note-shared')];
    };

    await expect(findNoteProject('note-shared', [THESIS, GRANT], load)).resolves.toBe(THESIS);
    expect(asked).toEqual([THESIS.id]);
  });
});
