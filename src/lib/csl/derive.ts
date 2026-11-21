/**
 * CSL -> `sources` derived columns, shared by the renderer and mirrored in
 * `src-tauri/src/db/sources.rs`.
 *
 * `title`, `authors_text`, `year` and `container` exist so SQLite can sort,
 * filter, and index without reading JSON (`docs/DATA-MODEL.md` section 5).
 * Both implementations must agree; the Rust side is covered by its own tests
 * and M5-01 asserts the pair against fixtures.
 *
 * These functions are total: an imported source may have only a title, and
 * every field is defensive because CSL arrives from providers and users.
 */

import type { CslItem, CslName } from './types';
import { yearOf } from './citeKey';

export interface DerivedColumns {
  /** Trimmed title, or `''` when absent. */
  title: string;
  /** `Family, Given; Family, Given`, or `''` when no name has a usable part. */
  authors: string;
  /** First year from `issued`, or `null`. */
  year: number | null;
  /** Trimmed `container-title`, or `null`. */
  container: string | null;
}

/** Formats one CSL name for the `authors_text` column. */
export function formatCslName(name: CslName): string {
  const family = name.family?.trim() ?? '';
  const given = name.given?.trim() ?? '';
  if (family.length > 0) {
    return given.length > 0 ? `${family}, ${given}` : family;
  }
  return name.literal?.trim() ?? '';
}

/** Formats every author for display and search: `Family, Given; ...`. */
export function formatAuthorText(csl: CslItem): string {
  return (csl.author ?? [])
    .map(formatCslName)
    .filter((name) => name.length > 0)
    .join('; ');
}

/**
 * Parses the form's author text back into structured CSL names.
 *
 * Users type `Family, Given; Family, Given` (the same string the edit form
 * shows). Splitting is on `;`, then on the last comma in a segment so a name
 * such as `Smith, Jr., John` keeps `Smith, Jr.` as the family part. A segment
 * with no comma becomes a family-only name, which keeps the round trip stable.
 */
export function parseAuthorText(text: string): CslName[] {
  return text
    .split(';')
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0)
    .map((segment) => {
      const comma = segment.lastIndexOf(',');
      if (comma === -1) {
        return { family: segment };
      }

      const family = segment.slice(0, comma).trim();
      const given = segment.slice(comma + 1).trim();
      if (family.length === 0) {
        return { literal: segment };
      }
      return given.length > 0 ? { family, given } : { family };
    });
}

/** Derives the four `sources` columns from a CSL record. Never throws. */
export function deriveColumns(csl: CslItem): DerivedColumns {
  const title = csl.title?.trim() ?? '';
  const container = csl['container-title']?.trim() ?? '';

  return {
    title,
    authors: formatAuthorText(csl),
    year: yearOf(csl) ?? null,
    container: container.length > 0 ? container : null,
  };
}

/**
 * True when the record has everything the export layer needs without a
 * warning: a title, at least one author with a family name, a year, and a
 * locator (container, DOI, or URL).
 */
export function metadataComplete(csl: CslItem): boolean {
  const title = csl.title?.trim() ?? '';
  const hasFamilyAuthor = (csl.author ?? []).some((name) => (name.family?.trim() ?? '').length > 0);
  const year = yearOf(csl);
  const hasLocator =
    (csl['container-title']?.trim() ?? '').length > 0 ||
    (csl.DOI?.trim() ?? '').length > 0 ||
    (csl.URL?.trim() ?? '').length > 0;

  return title.length > 0 && hasFamilyAuthor && year !== undefined && hasLocator;
}
