import { Link } from 'react-router-dom';
import { canTransition, READING_STATUSES, type ReadingStatus } from '../../lib/readingStatus';
import { AddToProjectButton } from '../projects/AddToProject';
import { LIBRARY_ROW_HEIGHT, type LibraryRow } from './libraryModel';

const STATUS_LABELS: Record<ReadingStatus, string> = {
  unread: 'Unread',
  skimming: 'Skimming',
  read: 'Read',
};

function authorLine(authors: string): string {
  const names = authors
    .split('; ')
    .map((name) => name.trim())
    .filter((name) => name.length > 0);

  if (names.length === 0) return 'Unknown authors';
  if (names.length <= 2) return names.join(', ');
  return `${names[0]} et al.`;
}

/** The reading-status dot used in the list rows and the inspector. */
export function ReadingStatusChip({ status }: { status: ReadingStatus }) {
  const modifier =
    status === 'read' ? 'status--read' : status === 'skimming' ? 'status--reading' : '';

  return (
    <span className={`status ${modifier}`.trim()}>
      <span className="status__dot" aria-hidden="true" />
      {STATUS_LABELS[status]}
    </span>
  );
}

export interface ReadingStatusControlProps {
  status: ReadingStatus;
  onChange: (status: ReadingStatus) => void;
  disabled?: boolean;
}

/**
 * Manual status control. A lower status is disabled because the write path
 * never downgrades; the service still enforces it if the click slips through.
 */
export function ReadingStatusControl({ status, onChange, disabled }: ReadingStatusControlProps) {
  return (
    <div className="chip-row" role="group" aria-label="Reading status">
      {READING_STATUSES.map((candidate) => {
        const allowed = canTransition(status, candidate);
        return (
          <button
            key={candidate}
            type="button"
            className={status === candidate ? 'chip chip--active' : 'chip'}
            aria-pressed={status === candidate}
            disabled={disabled === true || !allowed}
            title={allowed ? undefined : 'Reading status never downgrades'}
            onClick={() => onChange(candidate)}
          >
            {STATUS_LABELS[candidate]}
          </button>
        );
      })}
    </div>
  );
}

export interface PaperRowProps {
  row: LibraryRow;
  selected: boolean;
  onSelect: (id: string) => void;
}

/** One fixed-height library row; the table renders only the visible window. */
export default function PaperRow({ row, selected, onSelect }: PaperRowProps) {
  return (
    <tr
      className="library-row"
      aria-current={selected ? 'true' : undefined}
      style={{
        height: LIBRARY_ROW_HEIGHT,
        background: selected ? 'var(--panel-2)' : undefined,
        cursor: 'pointer',
      }}
      onClick={() => onSelect(row.id)}
    >
      <td className="table__title-cell" style={{ paddingTop: 8, paddingBottom: 8 }}>
        <Link
          className="source-title truncate"
          to={`/reader/${row.id}`}
          title={row.title}
          onClick={(event) => event.stopPropagation()}
        >
          {row.title.length > 0 ? row.title : 'Untitled paper'}
        </Link>
        <span className="source-kind">{row.citeKey}</span>
      </td>
      <td style={{ paddingTop: 8, paddingBottom: 8 }}>
        <div className="source-authors truncate" title={row.authors}>
          {authorLine(row.authors)}
        </div>
      </td>
      <td className="cell-num" style={{ paddingTop: 8, paddingBottom: 8 }}>
        {row.year ?? '—'}
      </td>
      <td style={{ paddingTop: 8, paddingBottom: 8 }}>
        <div className="truncate" title={row.container ?? 'Unknown venue'}>
          {row.container ?? '—'}
        </div>
      </td>
      <td style={{ paddingTop: 8, paddingBottom: 8 }}>
        <ReadingStatusChip status={row.readingStatus} />
      </td>
      <td style={{ paddingTop: 8, paddingBottom: 8 }}>
        <div className="tag-row">
          {row.tags.slice(0, 3).map((tag) => (
            <span className="tag" key={tag}>
              {tag}
            </span>
          ))}
        </div>
      </td>
      <td style={{ paddingTop: 8, paddingBottom: 8 }}>
        <div className="form-row" style={{ gap: 4, flexWrap: 'nowrap' }}>
          <button
            type="button"
            className="btn btn--sm"
            aria-pressed={selected}
            onClick={(event) => {
              event.stopPropagation();
              onSelect(row.id);
            }}
          >
            {selected ? 'Editing' : 'Edit metadata'}
          </button>
          <AddToProjectButton sourceId={row.id} label={`Add ${row.title} to a project`} compact />
        </div>
      </td>
    </tr>
  );
}
