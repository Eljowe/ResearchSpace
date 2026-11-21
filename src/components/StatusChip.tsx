import type { SourceStatus } from '../lib/db/types';

const LABELS: Record<SourceStatus, string> = {
  queued: 'Queued',
  reading: 'Reading',
  read: 'Read',
  archived: 'Archived',
};

export function StatusChip({ status }: { status: SourceStatus }) {
  return (
    <span className={`status status--${status}`}>
      <span className="status__dot" aria-hidden="true" />
      {LABELS[status]}
    </span>
  );
}
