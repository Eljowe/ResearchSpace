/**
 * Reading-status rules (UX section 14).
 *
 * Auto transitions only ever upgrade `unread -> skimming -> read`; a manual
 * change therefore wins because nothing here can lower a status.
 */

export type ReadingStatus = 'unread' | 'skimming' | 'read';

const RANK: Record<ReadingStatus, number> = {
  unread: 0,
  skimming: 1,
  read: 2,
};

export const SKIM_AFTER_MS = 20_000;
export const READ_LAST_PAGE_MS = 5_000;
export const SKIM_MAX_PAGE_FRACTION = 0.6;

export function isReadingStatus(value: unknown): value is ReadingStatus {
  return value === 'unread' || value === 'skimming' || value === 'read';
}

/** Never downgrade: return whichever status ranks higher. */
export function upgradeReadingStatus(
  current: ReadingStatus,
  candidate: ReadingStatus,
): ReadingStatus {
  return RANK[candidate] > RANK[current] ? candidate : current;
}

export interface ReadingProgress {
  /** Time since the document was opened. */
  elapsedMs: number;
  /** Distinct pages scrolled into the viewport. */
  pagesViewed: number;
  pageCount: number;
  /** Time the last page has been the current page; 0 when it has not been seen. */
  lastPageDwellMs: number;
}

/** Auto status from the current state and reading progress. */
export function autoReadingStatus(
  current: ReadingStatus,
  progress: ReadingProgress,
): ReadingStatus {
  const pageCount = Math.max(1, Math.floor(progress.pageCount));
  const viewed = Math.max(0, Math.min(pageCount, Math.floor(progress.pagesViewed)));

  let candidate: ReadingStatus = current;

  if (progress.lastPageDwellMs >= READ_LAST_PAGE_MS) {
    candidate = 'read';
  } else if (progress.elapsedMs >= SKIM_AFTER_MS && viewed <= SKIM_MAX_PAGE_FRACTION * pageCount) {
    candidate = 'skimming';
  }

  return upgradeReadingStatus(current, candidate);
}
