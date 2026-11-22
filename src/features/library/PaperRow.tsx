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

/** The row's collection toggle, built by the library for the active collection. */
export interface RowCollectionControl {
  id: string;
  name: string;
  /** True when the paper is a member of this collection. */
  member: boolean;
  busy: boolean;
  onToggle: (sourceId: string) => void;
}

export interface PaperRowProps {
  row: LibraryRow;
  selected: boolean;
  onSelect: (id: string) => void;
  /** Null when the library shows All papers and there is nothing to file into. */
  collection?: RowCollectionControl | null;
}

/** One fixed-height library row; the table renders only the visible window. */
export default function PaperRow({ row, selected, onSelect, collection = null }: PaperRowProps) {
  return (
    <tr
      className="library-row"
      aria-current={selected ? 'true' : undefined}
      style={{
        height: LIBRARY_ROW_HEIGHT,
        cursor: 'pointer',
      }}
      onClick={() => onSelect(row.id)}
    >
      <td
        className="table__title-cell library-table__cell--title"
        style={{ paddingTop: 8, paddingBottom: 8 }}
      >
        <Link
          className="source-title truncate"
          to={`/reader/${row.id}`}
          title={row.title}
          onClick={(event) => event.stopPropagation()}
        >
          {row.title.length > 0 ? row.title : 'Untitled paper'}
        </Link>
        <div className="library-row__secondary">
          <span className="source-kind">
            {row.citeKey}
            <span className="library-row__venue" title={row.container ?? 'Unknown venue'}>
              {', '}
              {row.container ?? 'Unknown venue'}
            </span>
          </span>
          {collection === null ? null : (
            <button
              type="button"
              className={collection.member ? 'chip chip--static chip--active' : 'chip chip--static'}
              style={{
                cursor: collection.busy ? 'progress' : 'pointer',
              }}
              aria-pressed={collection.member}
              aria-label={
                collection.member
                  ? `Remove ${row.title.length > 0 ? row.title : 'this paper'} from ${collection.name}`
                  : `Add ${row.title.length > 0 ? row.title : 'this paper'} to ${collection.name}`
              }
              title={
                collection.member
                  ? `In ${collection.name}; click to remove`
                  : `Add to ${collection.name}`
              }
              disabled={collection.busy}
              onClick={(event) => {
                event.stopPropagation();
                collection.onToggle(row.id);
              }}
            >
              <span className="truncate" style={{ maxWidth: 160 }}>
                {collection.member ? `In ${collection.name}` : `Add to ${collection.name}`}
              </span>
            </button>
          )}
        </div>
      </td>
      <td className="library-table__cell--authors" style={{ paddingTop: 8, paddingBottom: 8 }}>
        <div className="source-authors truncate" title={row.authors}>
          {authorLine(row.authors)}
        </div>
      </td>
      <td
        className="cell-num library-table__cell--year"
        style={{ paddingTop: 8, paddingBottom: 8 }}
      >
        {row.year ?? '—'}
      </td>
      <td className="library-table__cell--venue" style={{ paddingTop: 8, paddingBottom: 8 }}>
        <div className="truncate" title={row.container ?? 'Unknown venue'}>
          {row.container ?? '—'}
        </div>
      </td>
      <td className="library-table__cell--status" style={{ paddingTop: 8, paddingBottom: 8 }}>
        <ReadingStatusChip status={row.readingStatus} />
      </td>
      <td className="library-table__cell--tags" style={{ paddingTop: 8, paddingBottom: 8 }}>
        <div
          className="tag-row library-row__tags"
          title={row.tags.length > 0 ? row.tags.join(', ') : 'No tags'}
        >
          {row.tags.length === 0 ? (
            <span className="library-row__tag-more">—</span>
          ) : (
            <>
              <span className="tag">
                <span className="truncate">{row.tags[0]}</span>
              </span>
              {row.tags.length > 1 ? (
                <span className="library-row__tag-more">+{row.tags.length - 1}</span>
              ) : null}
            </>
          )}
        </div>
      </td>
      <td className="library-table__cell--metadata" style={{ paddingTop: 8, paddingBottom: 8 }}>
        <div className="form-row library-row__actions" style={{ gap: 4, flexWrap: 'nowrap' }}>
          <button
            type="button"
            className="btn btn--sm"
            aria-label="Edit metadata"
            aria-pressed={selected}
            onClick={(event) => {
              event.stopPropagation();
              onSelect(row.id);
            }}
          >
            {selected ? 'Editing' : 'Edit'}
          </button>
          <AddToProjectButton sourceId={row.id} label={`Add ${row.title} to a project`} compact />
        </div>
      </td>
    </tr>
  );
}
