/**
 * The bulk action bar for the library list.
 *
 * It appears while one or more shown papers are checked and offers the three
 * actions the per-source services already support: add a tag, set the reading
 * status, delete. Every run happens in `LibraryPage`; this component owns the
 * draft tag, the delete confirmation and the one live region that reports
 * progress and the final summary, and takes focus back to itself when a run
 * settles.
 */

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { READING_STATUSES, type ReadingStatus } from '../../lib/readingStatus';
import { bulkProgressText, paperCount, type BulkAction } from './bulkModel';

export type BulkOutcome =
  | { status: 'idle' }
  | { status: 'running'; action: BulkAction; done: number; total: number }
  | { status: 'done'; message: string };

export interface BulkActionBarProps {
  /** Papers the bar acts on: the checked rows the list is currently showing. */
  count: number;
  busy: boolean;
  /** Why Delete is unavailable, or null when it is allowed. */
  deleteDisabledReason: string | null;
  outcome: BulkOutcome;
  onAddTag: (tag: string) => void;
  onSetStatus: (status: ReadingStatus) => void;
  onDelete: () => void;
  onClear: () => void;
}

const STATUS_LABELS: Record<ReadingStatus, string> = {
  unread: 'Unread',
  skimming: 'Skimming',
  read: 'Read',
};

function outcomeText(outcome: BulkOutcome): string {
  if (outcome.status === 'running') {
    return bulkProgressText(outcome.action, outcome.done, outcome.total);
  }
  if (outcome.status === 'done') return outcome.message;
  return '';
}

export function BulkActionBar({
  count,
  busy,
  deleteDisabledReason,
  outcome,
  onAddTag,
  onSetStatus,
  onDelete,
  onClear,
}: BulkActionBarProps) {
  const [draft, setDraft] = useState('');
  const [confirming, setConfirming] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  // A settled run hands focus back to the bar, so the next Tab reaches its
  // controls rather than restarting from the top of the table.
  useEffect(() => {
    if (outcome.status !== 'done') return;
    setConfirming(false);
    setDraft('');
    rootRef.current?.focus();
  }, [outcome]);

  const handleAddTag = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const tag = draft.trim();
    if (tag.length === 0 || busy) return;
    onAddTag(tag);
  };

  return (
    <div
      ref={rootRef}
      className="library-bulk"
      role="region"
      aria-label="Bulk actions"
      tabIndex={-1}
    >
      <p className="library-bulk__count">
        <strong>{paperCount(count)}</strong> selected
      </p>

      <form className="form-row library-bulk__group" onSubmit={handleAddTag}>
        <input
          className="input library-bulk__input"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="Add tag…"
          aria-label="Tag to add to the selected papers"
          autoComplete="off"
          spellCheck={false}
          disabled={busy}
        />
        <button type="submit" className="btn btn--sm" disabled={busy || draft.trim().length === 0}>
          Add tag
        </button>
      </form>

      <div
        className="chip-row library-bulk__group"
        role="group"
        aria-label="Set reading status for the selected papers"
      >
        <span className="field__hint">Set status</span>
        {READING_STATUSES.map((status) => (
          <button
            key={status}
            type="button"
            className="chip"
            disabled={busy}
            onClick={() => onSetStatus(status)}
          >
            {STATUS_LABELS[status]}
          </button>
        ))}
      </div>

      {confirming ? (
        <div
          className="library-bulk__group library-bulk__confirm"
          role="group"
          aria-label="Confirm deletion"
        >
          <p className="field__hint" style={{ margin: 0 }}>
            Delete {paperCount(count)}? Their notes and briefs stay; the PDFs stay on disk.
          </p>
          <div className="form-row" style={{ gap: 6 }}>
            <button
              type="button"
              className="btn btn--sm library-bulk__danger"
              onClick={onDelete}
              disabled={busy || deleteDisabledReason !== null}
            >
              {busy ? 'Deleting…' : `Delete ${paperCount(count)}`}
            </button>
            <button
              type="button"
              className="btn btn--sm"
              onClick={() => setConfirming(false)}
              disabled={busy}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          className="btn btn--sm"
          onClick={() => setConfirming(true)}
          disabled={busy || deleteDisabledReason !== null}
        >
          Delete…
        </button>
      )}

      <button type="button" className="btn btn--sm" onClick={onClear} disabled={busy}>
        Clear selection
      </button>

      <p className="field__hint library-bulk__status" role="status" aria-live="polite">
        {outcomeText(outcome)}
      </p>

      {deleteDisabledReason === null ? null : (
        <p className="field__hint library-bulk__hint" style={{ width: '100%', margin: 0 }}>
          {deleteDisabledReason}
        </p>
      )}
    </div>
  );
}
