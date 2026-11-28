/**
 * Note references and passage citations (TASKS M3-05, M3-06).
 *
 * Pure and synchronous: parse the `[@key]` / `[@key, p. 12]` markers a note body
 * carries, turn one into the `note_refs` shape the shell stores, and aggregate
 * the rows a source's backlink panel shows. Nothing here reads the clock, a
 * file or a DOM.
 *
 * Two kinds share one record:
 * - `source`  a plain citation marker, no locator. `quote` is unset.
 * - `passage` a marker with a locator, or a citation the picker explicitly
 *             saved as a passage. Until M3-01 (text selection) lands the
 *             locator is the honest quote fallback: there is no selected text
 *             to persist yet, so the row is stored unresolved and the reader
 *             shows a "pending resolution" state rather than a fake jump.
 *
 * The renderer resolves a passage on open; the Rust side persists the quote and
 * leaves `anchor_id`/`page` null (`src-tauri/src/db/note_refs.rs`). The
 * `anchors` table stays the renderer's responsibility.
 */

import { uniqueCiteKey } from '../csl/citeKey';
import type { CslItem } from '../csl/types';
import type { Source } from '../db/types';
import type { StoredAnchor } from './reanchor';

/** One persisted reference, as the notes screen and reader see it. */
export interface NoteRef {
  /** Stable for the same note/source/locator; used as a React and URL key. */
  id: string;
  noteId: string;
  sourceId: string;
  kind: 'source' | 'passage';
  citeKey: string;
  locator?: string;
  quote?: string;
  /** Present only after the renderer has resolved the passage. */
  anchor?: StoredAnchor;
}

/** The library fields reference parsing needs. */
export interface NoteRefSource {
  id: string;
  citeKey: string;
}

/** One `[@key]` or `[@key, p. 12]` marker, without the brackets. */
export interface ParsedNoteRefMarker {
  citeKey: string;
  locator: string | null;
}

/** A note with its parsed refs; the input to the backlink aggregation. */
export interface NoteRefsForNote {
  noteId: string;
  noteTitle: string;
  refs: readonly NoteRef[];
}

/** One row of `backlinks_for_source`. */
export interface BacklinkRow {
  noteId: string;
  noteTitle: string;
  refCount: number;
  hasPassage: boolean;
}

/** Whole-marker form, anchored so a stray `[@` inside prose is not a match. */
const MARKER = /\[@([^,\]\s]+)(?:\s*,\s*([^\]]*?))?\s*\]/gu;

function collapseWhitespace(text: string): string {
  return text.trim().replace(/\s+/gu, ' ');
}

/**
 * Canonical locator text. Mirrors `normalizeLocator` in
 * `features/notes/citationPickerModel.ts`: `12` becomes `p. 12`, `pp. 12-14`
 * keeps its range, free text such as `Section 3` is kept as typed.
 *
 * Duplicated rather than imported because `lib/` may not import `features/`.
 */
export function normalizeNoteRefLocator(locator: string | null | undefined): string | null {
  if (locator === null || locator === undefined) return null;
  const text = collapseWhitespace(locator);
  if (text.length === 0) return null;

  const styled = /^(p{1,2})\.\s*(.*)$/iu.exec(text);
  if (styled !== null) {
    const prefix = (styled[1] ?? 'p').toLowerCase() === 'pp' ? 'pp.' : 'p.';
    const rest = (styled[2] ?? '').trim();
    return rest.length > 0 ? `${prefix} ${rest}` : prefix;
  }
  if (/^\d/u.test(text)) return `p. ${text}`;
  return text;
}

/**
 * Parse one marker. Surrounding whitespace is ignored; text that is not a
 * complete marker (`[@`, `key`, `[@key` without `]`) returns null.
 */
export function parseNoteRefMarker(text: string): ParsedNoteRefMarker | null {
  const trimmed = text.trim();
  const match = /^\[@([^,\]\s]+)(?:\s*,\s*([^\]]*?))?\s*\]$/u.exec(trimmed);
  if (match === null) return null;

  const key = match[1];
  if (key === undefined || key.length === 0) return null;
  return { citeKey: key, locator: normalizeNoteRefLocator(match[2] ?? null) };
}

/** Deterministic row id for one note/source/locator triple. */
export function noteRefId(noteId: string, sourceId: string, locator: string | null): string {
  return `${noteId}::${sourceId}::${locator ?? ''}`;
}

/**
 * Build the ref a citation insert should persist.
 *
 * Without a locator the row is source-level and carries no quote. With one it
 * is a passage row whose `quote` starts as the locator: M3-01 has not shipped,
 * so there is no selected passage text to store yet. Returns null when the
 * marker is malformed or names a different key than `source`.
 */
export function noteRefForInsert(
  source: NoteRefSource,
  marker: string,
  noteId = '',
): NoteRef | null {
  const parsed = parseNoteRefMarker(marker);
  if (parsed === null || parsed.citeKey !== source.citeKey) return null;

  const locator = parsed.locator;
  const ref: NoteRef = {
    id: noteRefId(noteId, source.id, locator),
    noteId,
    sourceId: source.id,
    kind: locator === null ? 'source' : 'passage',
    citeKey: source.citeKey,
  };
  if (locator !== null) {
    ref.locator = locator;
    ref.quote = locator;
  }
  return ref;
}

/**
 * Every ref in `body`, in reading order.
 *
 * Unknown cite keys are skipped (the caller reports them separately) and a
 * repeated `(source, locator)` pair is kept once, so re-saving a body never
 * multiplies rows. Distinct locators for the same source stay distinct: they
 * are different passages.
 */
export function refsFromNoteBody(
  body: string,
  sources: readonly NoteRefSource[],
  noteId = '',
): NoteRef[] {
  const byKey = new Map<string, NoteRefSource>();
  for (const source of sources) {
    if (!byKey.has(source.citeKey)) byKey.set(source.citeKey, source);
  }

  const refs: NoteRef[] = [];
  const seen = new Set<string>();
  for (const match of body.matchAll(MARKER)) {
    const marker = match[0];
    const parsed = parseNoteRefMarker(marker);
    if (parsed === null) continue;

    const source = byKey.get(parsed.citeKey);
    if (source === undefined) continue;

    const key = `${source.id}\u0000${parsed.locator ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const ref = noteRefForInsert(source, marker, noteId);
    if (ref !== null) refs.push(ref);
  }
  return refs;
}

/**
 * Backlink rows for one source, in the order the notes were given.
 *
 * The caller passes notes already sorted newest-first, matching the
 * `ORDER BY n.updated_at DESC` in `db::backlinks`. A note with both a plain
 * citation and a passage citation counts twice and reports `hasPassage`.
 */
export function backlinkRowsForSource(
  notes: readonly NoteRefsForNote[],
  sourceId: string,
): BacklinkRow[] {
  const rows: BacklinkRow[] = [];
  for (const note of notes) {
    const refs = note.refs.filter((ref) => ref.sourceId === sourceId);
    if (refs.length === 0) continue;
    rows.push({
      noteId: note.noteId,
      noteTitle: note.noteTitle,
      refCount: refs.length,
      hasPassage: refs.some((ref) => ref.kind === 'passage'),
    });
  }
  return rows;
}

/**
 * The library fields a note source exposes. Mirrors `citationKeyFor` in
 * `features/notes/NotesPage.tsx`, which now delegates here so the notes screen
 * and the browser reference store cannot drift.
 *
 * `taken` holds keys already used by the other sources in the same library, so
 * a derived collision gets the same `a`/`b` suffix as an export. A stored
 * desktop key is never passed here, so it is never rewritten.
 */
export function noteRefSourceFor(
  source: Source,
  taken: Iterable<string> = [],
): NoteRefSource {
  const author = source.authors[0] ?? 'Unknown';
  const parts = author.split(' ').filter((part) => part.length > 0);
  const family = parts[parts.length - 1] ?? author;
  const given = parts.slice(0, -1).join(' ');

  const entry: CslItem = {
    type: 'article-journal',
    title: source.title,
    author: [{ family, given }],
    'container-title': source.venue,
  };
  if (source.year !== null) entry.issued = { year: source.year };

  return { id: source.id, citeKey: uniqueCiteKey(entry, taken) };
}

/**
 * Every browser source as a note-ref source, in repository order, with
 * deterministic keys: the second of two otherwise identical papers gets the
 * suffixed key its export uses.
 */
export function noteRefSourcesFor(sources: readonly Source[]): NoteRefSource[] {
  const used = new Set<string>();
  return sources.map((source) => {
    const ref = noteRefSourceFor(source, used);
    used.add(ref.citeKey);
    return ref;
  });
}
