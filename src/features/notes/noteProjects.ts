/**
 * Which project a note is filed in, when the active project's list does not
 * carry it.
 *
 * `listNotes` returns unfiled notes under every project, so a note missing from
 * the active project's list is filed elsewhere. The caller passes the whole
 * project list, archived included: an archived project still owns the note and
 * naming it is more useful than pretending the note vanished.
 */

import type { NoteRecord, ProjectRecord } from '../../services/contracts';
import { listNotes } from '../../services/notes';

/** One project's notes; injectable so tests never touch a database. */
export type NoteListLoader = (projectId?: string) => Promise<NoteRecord[]>;

/**
 * The first project whose list contains `noteId`, or null when no project
 * owns it. The list order is the caller's; the scan stops at the first match.
 */
export async function findNoteProject(
  noteId: string,
  projects: readonly ProjectRecord[],
  load: NoteListLoader = listNotes,
): Promise<ProjectRecord | null> {
  for (const project of projects) {
    const notes = await load(project.id);
    if (notes.some((note) => note.id === noteId)) return project;
  }
  return null;
}
