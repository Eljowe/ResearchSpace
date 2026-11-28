/**
 * Export scope and format model (TASKS M5-05).
 *
 * Pure and deterministic. It takes the repository seam's `Source[]` and `Note[]`,
 * resolves the scope to CSL items, and routes the items to the committed
 * renderers (`docs/EXPORT.md` sections 1, 6 and 8). The dialog and
 * `services/export.ts` own no rules of their own; every count here is what the
 * dialog shows and what the file contains.
 *
 * The bibliography formats need `@citation-js`, which is heavy and irrelevant to
 * the routes that merely show the export button, so `buildExport` and
 * `buildExportFromCsl` await the renderer loaded on first use
 * (`lib/export/bibliographyLoader.ts`). Everything else here stays synchronous;
 * the counts in particular never touch the renderer.
 *
 * The browser seam has no `sources.csl_json`, so a `Source` row is mapped to a
 * CSL item with the same display-name parsing the library form uses. The
 * desktop dialog instead resolves items from `sources_csl_list` rows, which
 * carry the full stored record; `cslRowToExportItem` is that path.
 */

import { citeKey, uniqueCiteKeys } from '../../lib/csl/citeKey';
import { cslItemSchema } from '../../lib/csl/schema';
import type { CslItem, CslName, CslType } from '../../lib/csl/types';
import type { Note, Source } from '../../lib/db/types';
import type { StyleId } from '../../lib/export/bibliography';
import { loadBibliographyRenderer } from '../../lib/export/bibliographyLoader';
import { renderBibTeX, type ExportItem } from '../../lib/export/bibtex';
import { renderRIS } from '../../lib/export/ris';
import type { CslSourceRow, SourceListRow } from '../../services/contracts';
import { knownKeys } from '../notes/citationPickerModel';

/** What an export covers. */
export type ExportScope =
  { kind: 'library' } | { kind: 'selection'; ids: string[] } | { kind: 'cited'; noteIds: string[] };

export type ExportFormat =
  'apa' | 'chicago-author-date' | 'chicago-notes' | 'ieee' | 'vancouver' | 'bibtex' | 'ris';

export interface FormatOption {
  id: ExportFormat;
  /** Dialog label; names the style or file format, never the renderer. */
  label: string;
  /** Download extension, without the dot. */
  extension: string;
}

export const FORMAT_OPTIONS: readonly FormatOption[] = [
  { id: 'apa', label: 'APA 7', extension: 'txt' },
  { id: 'chicago-author-date', label: 'Chicago author-date', extension: 'txt' },
  { id: 'chicago-notes', label: 'Chicago notes-bibliography', extension: 'txt' },
  { id: 'ieee', label: 'IEEE', extension: 'txt' },
  { id: 'vancouver', label: 'Vancouver', extension: 'txt' },
  { id: 'bibtex', label: 'BibTeX', extension: 'bib' },
  { id: 'ris', label: 'RIS', extension: 'ris' },
];

const BIBLIOGRAPHY_STYLES: Partial<Record<ExportFormat, StyleId>> = {
  apa: 'apa',
  'chicago-author-date': 'chicago-author-date',
  'chicago-notes': 'chicago-notes',
  ieee: 'ieee',
  vancouver: 'vancouver',
};

export interface BuiltExport {
  /** The complete document; empty when the scope resolves to nothing. */
  text: string;
  /** Items that made it into `text`. */
  count: number;
  /**
   * Cited keys the notes mention that match no source. Always 0 outside the
   * cited scope; other scopes never drop an item.
   */
  skipped: number;
}

/** The dialog label for one format; falls back to the id for unknown input. */
export function formatLabel(format: ExportFormat): string {
  return FORMAT_OPTIONS.find((option) => option.id === format)?.label ?? format;
}

/**
 * `<library-slug>-<date>.<ext>` from `docs/EXPORT.md` section 8. The browser
 * seam has no library name, so the slug is the literal `library`.
 */
export function exportFileName(format: ExportFormat, now: Date = new Date()): string {
  const date = now.toISOString().slice(0, 10);
  const extension = FORMAT_OPTIONS.find((option) => option.id === format)?.extension ?? 'txt';
  return `library-${date}.${extension}`;
}

/**
 * One desktop list row in the repository's `Source` shape, so the export model
 * reads the real library instead of the browser seed. `sources_list` carries
 * display columns only: a field the row type does not have (DOI) stays empty
 * rather than being invented, and export never renders it.
 */
export function sourceFromRow(row: SourceListRow): Source {
  const authors = row.authors
    .split('; ')
    .map((name) => name.trim())
    .filter((name) => name.length > 0);

  return {
    id: row.id,
    title: row.title,
    authors,
    year: row.year,
    venue: row.container ?? '',
    abstract: row.abstract,
    url: row.url,
    status:
      row.readingStatus === 'read'
        ? 'read'
        : row.readingStatus === 'skimming'
          ? 'reading'
          : 'queued',
    tags: [...row.tags],
    kind: 'pdf',
    addedAt: row.addedAt,
    doi: null,
  };
}

/**
 * Display name -> CSL name. Mirrors `displayNameToCsl` in `LibraryPage` and the
 * author split in `NotesPage`, so a cite key derived here matches the key the
 * citation picker inserted into a note.
 */
function displayNameToCsl(name: string): CslName {
  const trimmed = name.trim();
  const comma = trimmed.lastIndexOf(',');
  if (comma > 0) {
    const family = trimmed.slice(0, comma).trim();
    const given = trimmed.slice(comma + 1).trim();
    if (family.length === 0) return { literal: trimmed };
    return given.length > 0 ? { family, given } : { family };
  }

  const parts = trimmed.split(/\s+/).filter((part) => part.length > 0);
  if (parts.length >= 2) {
    const family = parts[parts.length - 1] ?? trimmed;
    return { family, given: parts.slice(0, -1).join(' ') };
  }
  return { literal: trimmed };
}

/**
 * One library row as an export entry. A non-empty venue is treated as a
 * journal-like container; with no stored CSL type (M5-01) everything else is
 * `other`, which both BibTeX and RIS map to their generic entry.
 */
export function sourceToExportItem(source: Source): ExportItem {
  const type: CslType = source.venue.trim().length > 0 ? 'article-journal' : 'other';
  const item: ExportItem = { id: source.id, type, title: source.title };

  const authors = source.authors.map(displayNameToCsl).filter((name) => {
    const family = name.family?.trim() ?? '';
    return family.length > 0 || (name.literal?.trim() ?? '').length > 0;
  });
  if (authors.length > 0) item.author = authors;

  if (source.year !== null) item.issued = { 'date-parts': [[source.year]] };
  const venue = source.venue.trim();
  if (venue.length > 0) item['container-title'] = venue;

  item['citation-key'] = citeKey(item);
  return item;
}

/**
 * One row from `sources_csl_list` as an export entry.
 *
 * The stored CSL record is the source of truth, so DOI, volume, pages,
 * publisher, type, abstract and URL survive exactly as stored. The row's
 * `citeKey` travels as `citation-key`, and the internal source id replaces any
 * CSL `id` (docs/EXPORT.md section 1). A row whose record is `{}` — the
 * command's null fallback — has nothing to render but is still exported under
 * its stored key as `other`, so the count matches the live library.
 */
export function cslRowToExportItem(row: CslSourceRow): ExportItem {
  const parsed = cslItemSchema.safeParse(row.csl);
  // The schema is the runtime check for the CslItem subset; the cast only
  // restores the declared type after it succeeded.
  const base: CslItem = parsed.success
    ? { ...(parsed.data as CslItem), id: row.sourceId }
    : { id: row.sourceId, type: 'other' };

  return { ...base, 'citation-key': row.citeKey };
}

/** Every distinct key cited by the chosen notes, in first-appearance order. */
function citedKeysIn(noteIds: readonly string[], notes: readonly Note[]): Set<string> {
  const byId = new Map(notes.map((note) => [note.id, note] as const));
  const keys = new Set<string>();
  for (const noteId of noteIds) {
    const note = byId.get(noteId);
    if (note === undefined) continue;
    for (const key of knownKeys(note.body)) keys.add(key);
  }
  return keys;
}

/**
 * The items one scope covers, from any already-mapped item list. Library keeps
 * repository order; selection keeps the source order; cited follows the first
 * appearance of each key across the chosen notes.
 */
function scopeItems(
  items: readonly ExportItem[],
  scope: ExportScope,
  notes: readonly Note[],
): ExportItem[] {
  switch (scope.kind) {
    case 'library':
      return [...items];
    case 'selection': {
      const ids = new Set(scope.ids);
      return items.filter((item) => item.id !== undefined && ids.has(item.id));
    }
    case 'cited': {
      const keys = citedKeysIn(scope.noteIds, notes);
      return items.filter((item) => keys.has(item['citation-key'] ?? ''));
    }
  }
}

/**
 * The browser seam has no stored cite keys, so one is derived per source. A
 * derived key is suffixed deterministically (`okafor2024asparse`) when two
 * papers would otherwise collide, in repository order, so the exported `.bib`
 * and `.ris` keep one distinct key per paper.
 */
function derivedItems(sources: readonly Source[]): ExportItem[] {
  const items = sources.map(sourceToExportItem);
  const keys = uniqueCiteKeys(items);
  return items.map((item, index) => ({
    ...item,
    'citation-key': keys[index] ?? item['citation-key'],
  }));
}

/** The CSL items an export scope covers, in repository order. */
export function resolveItems(
  scope: ExportScope,
  sources: readonly Source[],
  notes: readonly Note[],
): ExportItem[] {
  return scopeItems(derivedItems(sources), scope, notes);
}

/** The same scope over full stored CSL rows from `sources_csl_list`. */
export function resolveCslItems(
  scope: ExportScope,
  rows: readonly CslSourceRow[],
  notes: readonly Note[],
): ExportItem[] {
  return scopeItems(rows.map(cslRowToExportItem), scope, notes);
}

/** The dialog's live count for a scope; equals the item count of `buildExport`. */
export function countFor(
  scope: ExportScope,
  sources: readonly Source[],
  notes: readonly Note[],
): number {
  return resolveItems(scope, sources, notes).length;
}

/** The same count over full stored CSL rows. */
export function countForCsl(
  scope: ExportScope,
  rows: readonly CslSourceRow[],
  notes: readonly Note[],
): number {
  return resolveCslItems(scope, rows, notes).length;
}

async function renderItems(items: readonly ExportItem[], format: ExportFormat): Promise<string> {
  const style = BIBLIOGRAPHY_STYLES[format];
  if (style !== undefined) {
    const renderBibliography = await loadBibliographyRenderer();
    return renderBibliography([...items], style);
  }
  if (format === 'bibtex') return renderBibTeX(items);
  return renderRIS(items);
}

/** The keys a cited scope must account for, or null for every other scope. */
function citedKeysFor(scope: ExportScope, notes: readonly Note[]): Set<string> | null {
  return scope.kind === 'cited' ? citedKeysIn(scope.noteIds, notes) : null;
}

async function buildFromItems(
  items: readonly ExportItem[],
  format: ExportFormat,
  citedKeys: Set<string> | null,
): Promise<BuiltExport> {
  const text = await renderItems(items, format);
  const skipped =
    citedKeys === null
      ? 0
      : [...citedKeys].filter((key) => !items.some((item) => item['citation-key'] === key)).length;

  return { text, count: items.length, skipped };
}

/**
 * Build the complete export document for a scope and format. Nothing is
 * written here: the caller hands `text` to the file sink only after this
 * returns, so a failed or cancelled export leaves no partial file.
 *
 * Resolving to a promise only covers loading the bibliography renderer; the
 * BibTeX and RIS formats finish without touching it.
 */
export async function buildExport(
  scope: ExportScope,
  sources: readonly Source[],
  notes: readonly Note[],
  format: ExportFormat,
): Promise<BuiltExport> {
  return buildFromItems(resolveItems(scope, sources, notes), format, citedKeysFor(scope, notes));
}

/** The same build over full stored CSL rows from `sources_csl_list`. */
export async function buildExportFromCsl(
  scope: ExportScope,
  rows: readonly CslSourceRow[],
  notes: readonly Note[],
  format: ExportFormat,
): Promise<BuiltExport> {
  return buildFromItems(resolveCslItems(scope, rows, notes), format, citedKeysFor(scope, notes));
}
