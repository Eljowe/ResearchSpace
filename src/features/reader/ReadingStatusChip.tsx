import { isReadingStatus, type ReadingStatus } from './readingStatus';

const LABELS: Record<ReadingStatus, string> = {
  unread: 'Unread',
  skimming: 'Skimming',
  read: 'Read',
};

const ORDER: readonly ReadingStatus[] = ['unread', 'skimming', 'read'];

export interface ReadingStatusChipProps {
  status: ReadingStatus;
  onChange: (status: ReadingStatus) => void;
}

/**
 * Reading-status menu (UX section 14). The chip label and dot carry the state;
 * the select is the manual override. Auto rules upstream only upgrade, so
 * choosing a higher status never gets lowered by a timer.
 */
export function ReadingStatusChip({ status, onChange }: ReadingStatusChipProps) {
  return (
    <span className={`reader-status reader-status--${status}`}>
      <span className="reader-status__dot" aria-hidden="true" />
      <select
        className="reader-status__select"
        value={status}
        aria-label="Reading status"
        onChange={(event) => {
          const next = event.target.value;
          if (isReadingStatus(next)) onChange(next);
        }}
      >
        {ORDER.map((option) => (
          <option key={option} value={option}>
            {LABELS[option]}
          </option>
        ))}
      </select>
    </span>
  );
}
