/**
 * Duplicate rules for the library (TASKS M1-03).
 *
 * Pure functions only: the import dialog, the library scan, and the merge
 * service all agree on what counts as the same DOI. A DOI is compared after
 * trimming, dropping the resolver prefix (`https://doi.org/` or `doi:`), and
 * lowercasing; the stored spelling is never rewritten.
 */

/** The fields the scan reads from a library row. */
export interface DuplicateScanRow {
  id: string;
  title: string;
  doi?: string | null;
}

/** Two or more rows that carry the same normalised DOI. */
export interface DuplicateGroup {
  /** Normalised DOI shared by every row in the group. */
  doi: string;
  rows: DuplicateScanRow[];
}

/** What opened the duplicate dialog. */
export type DuplicateEntry =
  | { kind: 'same-hash'; sourceId: string }
  | { kind: 'same-doi'; sourceId: string; path?: string }
  | { kind: 'group'; doi: string; ids: string[]; keepId: string };

/**
 * Normalises a DOI to its comparison form, or null when it is blank.
 *
 * `10.5555/ABC`, `doi:10.5555/abc`, and `https://doi.org/10.5555/Abc` all
 * become `10.5555/abc`.
 */
export function normalizeDoi(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;

  let doi = value.trim();
  if (doi.length === 0) return null;

  doi = doi.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '');
  doi = doi.replace(/^doi:\s*/i, '');
  doi = doi.trim().toLowerCase();

  return doi.length > 0 ? doi : null;
}

/** Groups rows by normalised DOI, keeping only groups of two or more. */
export function findDuplicateGroups(rows: readonly DuplicateScanRow[]): DuplicateGroup[] {
  const byDoi = new Map<string, DuplicateScanRow[]>();

  for (const row of rows) {
    const doi = normalizeDoi(row.doi);
    if (doi === null) continue;

    const group = byDoi.get(doi);
    if (group === undefined) byDoi.set(doi, [row]);
    else group.push(row);
  }

  return [...byDoi.entries()]
    .filter(([, group]) => group.length > 1)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([doi, group]) => ({ doi, rows: group }));
}

/**
 * The row a group keeps by default: the first one in library order, so the
 * choice is deterministic and the dialog can still offer every radio.
 */
export function defaultKeepId(group: DuplicateGroup): string {
  const first = group.rows[0];
  if (first === undefined) {
    throw new Error('A duplicate group always has at least two rows.');
  }
  return first.id;
}
