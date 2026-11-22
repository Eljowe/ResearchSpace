/**
 * Passage-citation helpers for the reader's selection toolbar.
 *
 * Pure and synchronous: the composer builds a note title, one `[@key, p. 12]`
 * marker and a body around the selected quote, and the reader hands the result
 * to the notes service. Locator normalisation is the same function the note
 * body parser uses, so the marker a save reads back is the marker it wrote.
 */

import { normalizeNoteRefLocator } from '../../lib/anchor/noteRef';
import { NOTE_TITLE_MAX_LENGTH } from '../../services/contracts';

/** Newest notes the composer offers; the list itself is already newest-first. */
export const CITE_NOTE_LIMIT = 8;

/** Title used when the paper has no library title to name it with. */
export const CITE_FALLBACK_TITLE = 'Quote from this paper';

/** One `[@key]` or `[@key, p. 12]` marker with the locator normalised. */
export function citeMarker(citeKey: string, locator: string | null): string {
  const key = citeKey.trim();
  const normalized = normalizeNoteRefLocator(locator);
  return normalized === null ? `[@${key}]` : `[@${key}, ${normalized}]`;
}

/**
 * Note title for a new passage citation: `Quote from <paper title>`, clamped to
 * the stored title cap with an ellipsis. A blank paper title uses honest copy
 * rather than producing a title that says nothing.
 */
export function citeNoteTitle(paperTitle: string): string {
  const trimmed = paperTitle.trim();
  const title = trimmed.length === 0 ? CITE_FALLBACK_TITLE : `Quote from ${trimmed}`;
  if (title.length <= NOTE_TITLE_MAX_LENGTH) return title;

  const head = title.slice(0, NOTE_TITLE_MAX_LENGTH - 1).trimEnd();
  return `${head}…`;
}

export interface CiteNoteBodyInput {
  quote: string;
  citeKey: string;
  locator: string | null;
}

/** A new note's Markdown: the selected quote, then the citation marker. */
export function citeNoteBody(input: CiteNoteBodyInput): string {
  return `> ${input.quote.trim()}\n\n${citeMarker(input.citeKey, input.locator)}`;
}

/**
 * Appends a citation marker to an existing note. A body that already carries
 * the exact marker is left alone, so re-citing the same passage never doubles
 * the reference. Existing trailing whitespace is dropped before the blank line.
 */
export function appendCiteMarker(body: string, citeKey: string, locator: string | null): string {
  const marker = citeMarker(citeKey, locator);
  if (body.includes(marker)) return body;

  const trimmed = body.trimEnd();
  return trimmed.length === 0 ? marker : `${trimmed}\n\n${marker}`;
}

/**
 * The notes the composer offers: at most `limit` (capped at `CITE_NOTE_LIMIT`)
 * of an already newest-first list. A negative limit yields none.
 */
export function recentCiteNotes<T>(notes: readonly T[], limit = CITE_NOTE_LIMIT): T[] {
  const safe = Math.min(CITE_NOTE_LIMIT, Math.max(0, Math.floor(limit)));
  return notes.slice(0, safe);
}
