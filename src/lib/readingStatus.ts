/**
 * Reading-status rules (UX section 14), pure and synchronous.
 *
 * Auto transitions only ever upgrade `unread -> skimming -> read`, so a manual
 * `read` can never be undone by a later auto rule. The server enforces the same
 * order in `src-tauri/src/db/sources_list.rs`; this module is the renderer's
 * copy for chips, disabled options, and tests.
 */

import type { Source } from './db/types';

export type ReadingStatus = 'unread' | 'skimming' | 'read';

export const READING_STATUSES: readonly ReadingStatus[] = ['unread', 'skimming', 'read'];

/** `unread < skimming < read`. */
export const READING_STATUS_RANK: Readonly<Record<ReadingStatus, number>> = {
  unread: 0,
  skimming: 1,
  read: 2,
};

/** Auto `skimming` needs at least this long in the document. */
export const SKIM_AFTER_SECONDS = 20;
/** Auto `read` needs the final page to have been current this long. */
export const READ_LAST_PAGE_SECONDS = 5;
/** Auto `skimming` stops applying once more than this share of pages was seen. */
export const SKIM_MAX_PAGE_FRACTION = 0.6;

export function isReadingStatus(value: unknown): value is ReadingStatus {
  return value === 'unread' || value === 'skimming' || value === 'read';
}

export function statusRank(status: ReadingStatus): number {
  return READING_STATUS_RANK[status];
}

/**
 * The seed rows carry a legacy `SourceStatus`; map it to the UX reading status
 * so the browser library still shows a sensible mix before any manual change.
 */
export function legacyReadingStatus(source: Pick<Source, 'status'>): ReadingStatus {
  if (source.status === 'read') return 'read';
  if (source.status === 'reading') return 'skimming';
  return 'unread';
}

/**
 * True when moving from `from` to `to` is allowed.
 *
 * A higher status is an upgrade and the same status is an idempotent no-op; a
 * lower status is a downgrade and is refused. Auto rules and the manual status
 * control both use this so the never-downgrade rule has one definition.
 */
export function canTransition(from: ReadingStatus, to: ReadingStatus): boolean {
  return statusRank(to) >= statusRank(from);
}

export interface ReadingProgress {
  /** Distinct pages viewed so far. */
  pagesRead: number;
  /** Total pages; a value below 1 is treated as one page. */
  pageCount: number;
  /** Time spent in the document, in seconds. */
  secondsInDoc: number;
}

function nonNegative(value: number, fallback = 0): number {
  return Number.isFinite(value) ? Math.max(0, value) : fallback;
}

/**
 * The status the auto rules would assign from the given progress.
 *
 * - `read` when every page has been seen and the reading has lasted at least
 *   `READ_LAST_PAGE_SECONDS` (standing in for a 5 s dwell on the last page);
 * - otherwise `skimming` after `SKIM_AFTER_SECONDS` while at most 60% of pages
 *   have been viewed;
 * - otherwise `unread`.
 *
 * The caller still passes the result through `canTransition` (or its own
 * upgrade check) before writing, which is what keeps the rule monotonic.
 */
export function autoStatus(progress: ReadingProgress): ReadingStatus {
  const rawPageCount = Math.floor(nonNegative(progress.pageCount, 1));
  const pageCount = Math.max(1, rawPageCount);
  const pagesRead =
    rawPageCount <= 0
      ? pageCount
      : Math.min(pageCount, Math.floor(nonNegative(progress.pagesRead)));
  const seconds = nonNegative(progress.secondsInDoc);

  if (pagesRead >= pageCount && seconds >= READ_LAST_PAGE_SECONDS) {
    return 'read';
  }
  if (seconds >= SKIM_AFTER_SECONDS && pagesRead <= SKIM_MAX_PAGE_FRACTION * pageCount) {
    return 'skimming';
  }
  return 'unread';
}
