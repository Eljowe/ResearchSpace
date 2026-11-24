/**
 * Duplicate grouping for the library scan (TASKS M1-03).
 *
 * Desktop: `source_duplicates_scan` returns one row per live source with its DOI
 * and preferred file hash. A plain browser has no byte store, so the scan groups
 * the session repository's rows by DOI only — the same rule `checkDuplicate`
 * applies there — and skips the ids merged away in this session, like the
 * desktop scan's `sources.deleted_at` filter. Grouping is pure in either mode,
 * so the rules are tested without SQLite and the dialog receives only real
 * groups.
 *
 * A shared file hash is the strongest claim (identical bytes); a shared DOI with
 * different bytes is `same-doi`, and the dialog then offers one merge for the
 * whole paper.
 */

import { repository as defaultRepository } from '../db/memory';
import type { DuplicateEntry } from '../features/library/mergeModel';
import { normalizeDoi } from '../features/library/mergeModel';
import type { Repository } from '../lib/db/types';
import {
  sourceDuplicateRowSchema,
  type SourceDuplicateRow,
  type SourceDuplicatesScanResult,
} from './contracts';
import { invoke, isTauriRuntime } from './ipc';
import { hiddenBrowserSourceIds } from './merge';

/** Why the rows belong together: identical bytes, or one paper behind two files. */
export type DuplicateGroupKind = 'same-hash' | 'same-doi';

/** Two or more scanned rows that describe the same paper. */
export interface ScannedDuplicateGroup {
  kind: DuplicateGroupKind;
  /** The shared SHA-256 for `same-hash`; the normalised DOI for `same-doi`. */
  key: string;
  rows: SourceDuplicateRow[];
}

function normalizeHash(value: string | null): string | null {
  const hash = value?.trim().toLowerCase() ?? '';
  return hash.length > 0 ? hash : null;
}

/** True when every row carries the same non-empty hash. */
function sharesOneHash(rows: readonly SourceDuplicateRow[]): boolean {
  const first = normalizeHash(rows[0]?.contentHash ?? null);
  if (first === null) return false;
  return rows.every((row) => normalizeHash(row.contentHash) === first);
}

function bucketBy(
  rows: readonly SourceDuplicateRow[],
  keyOf: (row: SourceDuplicateRow) => string | null,
): Map<string, SourceDuplicateRow[]> {
  const buckets = new Map<string, SourceDuplicateRow[]>();
  for (const row of rows) {
    const key = keyOf(row);
    if (key === null) continue;
    const bucket = buckets.get(key);
    if (bucket === undefined) buckets.set(key, [row]);
    else bucket.push(row);
  }
  return buckets;
}

/** Deterministic iteration: keys sorted ascending. */
function sortedBuckets(
  buckets: Map<string, SourceDuplicateRow[]>,
): Array<[string, SourceDuplicateRow[]]> {
  return [...buckets.entries()].sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
}

/**
 * Groups scanned rows by hash first, then DOI.
 *
 * Buckets whose members already share one hash are left to the hash pass, which
 * names the real reason; every other DOI bucket of two or more becomes a
 * `same-doi` group covering the whole bucket, so one merge resolves the paper.
 * Output is ordered hash groups first, then DOI groups, each by key.
 *
 * A DOI group with differing hashes therefore always surfaces as `same-doi`,
 * never as `same-hash`.
 */
export function groupDuplicates(rows: readonly SourceDuplicateRow[]): ScannedDuplicateGroup[] {
  const sameHash: ScannedDuplicateGroup[] = [];
  const sameDoi: ScannedDuplicateGroup[] = [];
  const grouped = new Set<string>();

  const doiBuckets = bucketBy(rows, (row) => normalizeDoi(row.doi));
  for (const [doi, bucket] of sortedBuckets(doiBuckets)) {
    if (bucket.length < 2 || sharesOneHash(bucket)) continue;
    sameDoi.push({ kind: 'same-doi', key: doi, rows: bucket });
    for (const row of bucket) grouped.add(row.id);
  }

  const hashBuckets = bucketBy(
    rows.filter((row) => !grouped.has(row.id)),
    (row) => normalizeHash(row.contentHash),
  );
  for (const [hash, bucket] of sortedBuckets(hashBuckets)) {
    if (bucket.length < 2) continue;
    sameHash.push({ kind: 'same-hash', key: hash, rows: bucket });
  }

  return [...sameHash, ...sameDoi];
}

/**
 * The dialog entry for one scanned group: the first row is the default keeper,
 * matching `defaultKeepId` for a DOI-only group.
 */
export function duplicateEntry(group: ScannedDuplicateGroup): DuplicateEntry {
  const [first] = group.rows;
  if (first === undefined) {
    throw new Error('A duplicate group always has at least two rows.');
  }

  return {
    kind: 'group',
    doi: group.key,
    ids: group.rows.map((row) => row.id),
    keepId: first.id,
  };
}

/** Seams for the browser scan; tests replace them with seeded fakes. */
export interface BrowserScanDeps {
  repository?: Pick<Repository, 'listSources'>;
  /** Ids merged away in this session; defaults to the merge service's set. */
  hiddenIds?: ReadonlySet<string>;
}

/**
 * Scans the library for duplicates.
 *
 * Browser: every session repository row that was not merged away, grouped by
 * DOI (there is no hash store to group by bytes). Desktop: `source_duplicates_scan`.
 *
 * @throws {IpcError} the command's own error code when the desktop scan fails.
 */
export async function scanDuplicates(deps: BrowserScanDeps = {}): Promise<ScannedDuplicateGroup[]> {
  if (!isTauriRuntime()) {
    const repository = deps.repository ?? defaultRepository;
    const hidden = deps.hiddenIds ?? hiddenBrowserSourceIds();
    const rows = repository
      .listSources()
      .filter((source) => !hidden.has(source.id))
      .map((source) =>
        sourceDuplicateRowSchema.parse({
          id: source.id,
          title: source.title,
          doi: source.doi ?? null,
          contentHash: null,
        }),
      );

    return groupDuplicates(rows);
  }

  const result = await invoke<SourceDuplicatesScanResult>('source_duplicates_scan');
  return groupDuplicates(result.rows);
}
