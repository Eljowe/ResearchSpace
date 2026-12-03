/**
 * Pure selectors for the reader's notes margin.
 *
 * The panel resolves the paper's backlinks through `services/noteRefs` and the
 * note bodies through `services/notes`; this module only joins them, orders the
 * rows, validates the composer and makes sure a saved note carries the same
 * `[@citeKey]` marker the Notes screen uses for source references.
 */

import { refsFromNoteBody, type NoteRefSource } from '../../lib/anchor/noteRef';
import type { BacklinkRowRecord, NoteRecord } from '../../services/contracts';

/** How long the margin editor waits after the last edit before saving. */
export const MARGIN_AUTOSAVE_DELAY_MS = 800;

export interface ReaderNoteRow {
  noteId: string;
  /** Display label, never empty. */
  title: string;
  /** The stored title, empty when the note is untitled. */
  rawTitle: string;
  /** First meaningful line of the body. */
  snippet: string;
  body: string;
  updatedAt: string;
  refCount: number;
  hasPassage: boolean;
}

export type ReaderNotesStatus = 'loading' | 'failed' | 'empty' | 'ready';

export type ComposerValidation = { ok: true } | { ok: false; hint: string };

/** The list label: the stored title, or a stable placeholder. */
export function readerNoteTitle(title: string | null): string {
  const trimmed = (title ?? '').trim();
  return trimmed.length > 0 ? trimmed : 'Untitled note';
}

/** The first meaningful body line, skipping headings and citation markers. */
export function readerNoteSnippet(body: string): string {
  const line = body
    .split('\n')
    .filter((part) => !/^\s*#{1,6}\s/u.test(part))
    .map((part) =>
      part
        .replace(/\[@[^\]]+\]/g, '')
        .replace(/\s+/gu, ' ')
        .trim(),
    )
    .find((part) => part.length > 0);
  if (line === undefined) return 'Empty note';
  return line.length > 90 ? `${line.slice(0, 89)}…` : line;
}

/**
 * Joins the source's backlink rows to their notes and orders them newest first,
 * matching the notes list. Rows whose note is missing are skipped, and a note
 * that produced several refs is shown once.
 */
export function notesForSource(
  backlinks: readonly BacklinkRowRecord[],
  notes: readonly NoteRecord[],
): ReaderNoteRow[] {
  const byId = new Map(notes.map((note) => [note.id, note]));
  const rows: ReaderNoteRow[] = [];
  const seen = new Set<string>();

  for (const link of backlinks) {
    if (seen.has(link.noteId)) continue;
    const note = byId.get(link.noteId);
    if (note === undefined) continue;

    seen.add(link.noteId);
    rows.push({
      noteId: note.id,
      title: readerNoteTitle(note.title),
      rawTitle: note.title ?? '',
      snippet: readerNoteSnippet(note.body),
      body: note.body,
      updatedAt: note.updatedAt,
      refCount: link.refCount,
      hasPassage: link.hasPassage,
    });
  }

  return rows.sort((a, b) => {
    const byUpdated = b.updatedAt.localeCompare(a.updatedAt);
    return byUpdated !== 0 ? byUpdated : b.noteId.localeCompare(a.noteId);
  });
}

/**
 * The cite source the composer marks a saved note with, but only while the
 * library row belongs to the open paper.
 *
 * `getSourceOverview` answers one navigation behind the route, so a paper switch
 * briefly leaves the previous paper's row in state. Handing that row to the
 * composer wrote the previous paper's cite key into a note about the new paper;
 * a mismatch therefore yields no source, which the composer treats as "not in
 * the library" instead of guessing.
 */
export function refSourceForPaper(
  overview: { id: string; citeKey: string } | null,
  effectiveSourceId: string,
): NoteRefSource | null {
  if (overview === null || overview.id !== effectiveSourceId) return null;
  return { id: overview.id, citeKey: overview.citeKey };
}

/** The panel's visible state, with loading and failure taking precedence. */
export function readerNotesStatus(input: {
  loading: boolean;
  error: string | null;
  count: number;
}): ReaderNotesStatus {
  if (input.loading) return 'loading';
  if (input.error !== null) return 'failed';
  return input.count === 0 ? 'empty' : 'ready';
}

/**
 * A margin note needs a body; a title on its own is a no-op with a quiet hint
 * rather than a save that creates an empty note.
 */
export function validateComposer(input: { title: string; body: string }): ComposerValidation {
  if (input.body.trim().length === 0) {
    return {
      ok: false,
      hint: 'Write a note body to save it; a title on its own is not enough.',
    };
  }
  return { ok: true };
}

/**
 * Appends the paper's citation marker when the body does not already cite it.
 *
 * The marker is the existing seam: `note_refs_sync` (desktop) and the browser
 * reference store both derive a note's source refs from its Markdown body, so
 * the new note lands in `backlinksForSource` without a second reference table.
 */
export function withSourceMarker(body: string, source: NoteRefSource | null): string {
  if (source === null) return body;
  if (refsFromNoteBody(body, [source]).length > 0) return body;

  const marker = `[@${source.citeKey}]`;
  const trimmed = body.trimEnd();
  return trimmed.length === 0 ? marker : `${trimmed}\n\n${marker}`;
}
