/**
 * Pure helpers for the library's bulk selection and its actions.
 *
 * Bulk actions are loops over the existing per-source services
 * (`setSourceTags`, `setReadingStatus`, `deleteSource`); there is no bulk
 * command, so the page runs them one at a time and reports counts. This module
 * owns the set arithmetic, the progress copy and the final summary so the page
 * holds no message text.
 */

/** The three bulk actions, each one round trip per checked paper. */
export type BulkAction = 'tag' | 'status' | 'delete';

/** What one finished run did, in counts only — never a command message. */
export interface BulkTally {
  action: BulkAction;
  succeeded: number;
  /** Papers the change did not apply to (tag already present, list full). */
  skipped: number;
  failed: number;
}

/** "1 paper" / "12 papers"; the summary and the confirm copy share it. */
export function paperCount(count: number): string {
  return count === 1 ? '1 paper' : `${count} papers`;
}

/** Toggles one id in a checked set, returning a new set. */
export function toggleCheckedId(checked: ReadonlySet<string>, id: string): ReadonlySet<string> {
  const next = new Set(checked);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

/** Checks or clears every id in `ids`, returning a new set. */
export function setCheckedIds(
  checked: ReadonlySet<string>,
  ids: readonly string[],
  selected: boolean,
): ReadonlySet<string> {
  const next = new Set(checked);
  for (const id of ids) {
    if (selected) next.add(id);
    else next.delete(id);
  }
  return next;
}

/** The checked ids that are also on screen, in list order. */
export function checkedIdsInOrder(
  checked: ReadonlySet<string>,
  rows: readonly { id: string }[],
): string[] {
  return rows.filter((row) => checked.has(row.id)).map((row) => row.id);
}

/**
 * The export dialog's selection scope: every checked row in list order, or the
 * row being inspected when nothing is ticked. Checked rows win, so starting a
 * tick never silently drops the earlier checked set.
 */
export function exportSelection(
  checked: ReadonlySet<string>,
  rows: readonly { id: string }[],
  inspectedId: string | null,
): string[] {
  const ids = checkedIdsInOrder(checked, rows);
  if (ids.length > 0) return ids;
  return inspectedId !== null && rows.some((row) => row.id === inspectedId) ? [inspectedId] : [];
}

/**
 * The live progress line while a run is in flight. Counts only; a long run is
 * polled every few items rather than per paper.
 */
export function bulkProgressText(action: BulkAction, done: number, total: number): string {
  const verb =
    action === 'tag' ? 'Adding tag' : action === 'status' ? 'Setting status' : 'Deleting';
  return `${verb}: ${done} of ${paperCount(total)}…`;
}

/**
 * The one summary announced after a run. A failure is named only as a count:
 * the caught error can carry command text, so it is never shown here.
 */
export function bulkSummaryText(tally: BulkTally): string {
  const { action, succeeded, skipped, failed } = tally;

  let head: string;
  if (action === 'tag') {
    head = `Tag added to ${paperCount(succeeded)}.`;
  } else if (action === 'status') {
    head = `Reading status set for ${paperCount(succeeded)}.`;
  } else {
    head = `${paperCount(succeeded)} deleted.`;
  }

  const tails: string[] = [];
  if (skipped > 0) tails.push(`${skipped} unchanged`);
  if (failed > 0) tails.push(`${failed} failed`);
  return tails.length === 0 ? head : `${head} ${tails.join('; ')}.`;
}
