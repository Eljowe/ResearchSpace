/**
 * Note export: Markdown plus a cited-only BibTeX (TASKS M3-07).
 *
 * Pure and deterministic: the note body is copied, citation markers are kept as
 * Pandoc citeproc syntax, and the only additions are the generated
 * `## References` list and the `.bib` document. Nothing here reads a clock, a
 * file or a setting (`docs/EXPORT.md` sections 6 and 7). The one asynchronous
 * step is loading the bibliography renderer, which keeps `@citation-js` out of
 * the chunks the notes screen loads; `exportNote` resolves once it is available.
 *
 * Locators. `[@key, p. 12]` / `[@key, pp. 12-14]` are left inline and untouched:
 * the marker already carries the locator, and Pandoc's citeproc understands the
 * same form. The row's "page locators stay as blockquote attributions" rule is
 * therefore the blockquote case: a body such as
 *
 *     > "We employ a mixture-of-experts layer."
 *     > -- Vaswani et al., p. 4 [@vaswani2017attention, p. 4]
 *
 * is kept byte-for-byte. There is nothing to transform, because the locator is
 * already part of the marker inside the blockquote, and rewriting it would only
 * risk breaking the quote (`docs/EXPORT.md` section 7, last bullet).
 *
 * Keys. Markers are matched with the same expression as the editor's
 * `knownKeys` (`features/notes/citationPickerModel.ts`); the pattern is
 * duplicated here because `lib/` may not import from `features/`.
 */

import type { CslName, CslType } from '../csl/types';
import { loadBibliographyRenderer } from './bibliographyLoader';
import { renderBibTeX, singleLine, type ExportItem } from './bibtex';

/** The part of a stored note an export needs. */
export interface NoteExportNote {
  title: string;
  body: string;
}

/**
 * One citation source, in the shape the notes screen already builds
 * (`CitationSource`): display-name strings rather than CSL names. The two
 * interfaces are structurally compatible, so `NotesPage` passes its list
 * through unchanged.
 */
export interface NoteExportSource {
  id: string;
  /** Stored `cite_key`, e.g. `okafor2024sparse`. */
  citeKey: string;
  title: string;
  authors: readonly string[];
  year: number | null;
}

export interface NoteExportOptions {
  /** Heading above the generated list; defaults to `References`. */
  referencesHeading?: string;
}

export interface NoteExportResult {
  /** The note body with markers intact, followed by the references list. */
  markdown: string;
  /** Cited-only BibTeX, keys equal to each source's own cite key. */
  bibtex: string;
  /** Every distinct cited key, in body order, including unknown ones. */
  citedKeys: string[];
  /** Cited keys with no source, in body order; warned about, never fatal. */
  missingKeys: string[];
}

/** Same pattern as `knownKeys` in `features/notes/citationPickerModel.ts`. */
const CITATION_MARKER = /\[@([^,\]\s]+)/g;

const DEFAULT_REFERENCE_HEADING = 'References';

/**
 * Every display name is treated as a journal article until M5-01 supplies the
 * stored CSL type. This matches the note screen's cite-key derivation.
 */
const NOTE_SOURCE_TYPE: CslType = 'article-journal';

/**
 * Display name -> CSL name. Mirrors `displayNameToCsl` in
 * `features/export/exportModel.ts` so a reference rendered here is named the
 * same way as one rendered by the library export.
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

/** One note source as an export entry; `citation-key` is its stored key. */
function toExportItem(source: NoteExportSource): ExportItem {
  const item: ExportItem = {
    id: source.id,
    type: NOTE_SOURCE_TYPE,
    'citation-key': source.citeKey,
  };

  const title = singleLine(source.title);
  if (title.length > 0) item.title = title;

  const authors = source.authors
    .map((name) => singleLine(name))
    .map(displayNameToCsl)
    .filter(
      (name) => (name.family?.trim() ?? '').length > 0 || (name.literal?.trim() ?? '').length > 0,
    );
  if (authors.length > 0) item.author = authors;

  if (source.year !== null) item.issued = { 'date-parts': [[source.year]] };

  return item;
}

/** Distinct cited keys in first-appearance order. */
function citedKeysIn(body: string): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const match of body.matchAll(CITATION_MARKER)) {
    const key = match[1];
    if (key === undefined || key.length === 0 || seen.has(key)) continue;
    seen.add(key);
    keys.push(key);
  }
  return keys;
}

/** Plain code-unit comparison, so ordering does not depend on the machine's locale. */
function compareKeys(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

function referenceHeading(options: NoteExportOptions): string {
  const heading = options.referencesHeading?.trim() ?? '';
  return heading.length > 0 ? heading : DEFAULT_REFERENCE_HEADING;
}

/**
 * Join the body and the reference list. The body is otherwise byte-identical;
 * only whitespace at the very end is trimmed, so the heading always starts
 * after exactly one blank line.
 */
function composeDocument(body: string, references: string): string {
  const base = body.trimEnd();
  if (references.length === 0) return base.length === 0 ? '' : `${base}\n`;
  if (base.length === 0) return `${references}\n`;
  return `${base}\n\n${references}\n`;
}

/**
 * Build the Markdown and `.bib` for one note.
 *
 * - Markdown is the body verbatim (markers, locators and blockquotes included)
 *   plus `## References` when at least one cited key matches a source. The list
 *   is rendered in APA and sorted by the style's own rules.
 * - BibTeX covers only the cited, found sources, sorted by key for stable
 *   diffs; each key is the source's own `citeKey`.
 * - Unknown keys are reported in `missingKeys` and left out of both generated
 *   sections, so export never fails because of a hand-typed marker.
 */
export async function exportNote(
  note: NoteExportNote,
  sources: readonly NoteExportSource[],
  options: NoteExportOptions = {},
): Promise<NoteExportResult> {
  const byKey = new Map<string, NoteExportSource>();
  for (const source of sources) {
    if (!byKey.has(source.citeKey)) byKey.set(source.citeKey, source);
  }

  const citedKeys = citedKeysIn(note.body);
  const found: NoteExportSource[] = [];
  const missingKeys: string[] = [];
  for (const key of citedKeys) {
    const source = byKey.get(key);
    if (source === undefined) missingKeys.push(key);
    else found.push(source);
  }

  const bibliography =
    found.length === 0 ? '' : (await loadBibliographyRenderer())(found.map(toExportItem), 'apa');
  const references =
    bibliography.length === 0 ? '' : `## ${referenceHeading(options)}\n\n${bibliography}`;

  const bibItems = [...found]
    .sort((a, b) => compareKeys(a.citeKey, b.citeKey) || compareKeys(a.id, b.id))
    .map(toExportItem);

  return {
    markdown: composeDocument(note.body, references),
    bibtex: renderBibTeX(bibItems),
    citedKeys,
    missingKeys,
  };
}

/** Illegal in a Windows file name; replaced before the slug is built. */
const ILLEGAL_FILE_CHARS = /[<>:"/\\|?*\u0000-\u001f]/g;

const MAX_SLUG_LENGTH = 60;

/**
 * `note-<slug>` slug from a note title (`docs/EXPORT.md` section 8). Lowercased,
 * diacritics folded, illegal Windows characters and whitespace become `-`, runs
 * collapsed, and an empty result falls back to `untitled`.
 */
export function noteSlug(title: string): string {
  const slug = title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(ILLEGAL_FILE_CHARS, '-')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/[-.]+$/, '');

  return slug.length > 0 ? slug : 'untitled';
}
