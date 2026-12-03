import { Link } from 'react-router-dom';
import { READING_STATUSES, type ReadingStatus } from '../../lib/readingStatus';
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
 * Manual status control. Every status is offered because a manual change writes
 * exactly what the user picks in either direction; the automatic rule that
 * never downgrades lives in the service, not here.
 */
export function ReadingStatusControl({ status, onChange, disabled }: ReadingStatusControlProps) {
  return (
    <div className="chip-row" role="group" aria-label="Reading status">
      {READING_STATUSES.map((candidate) => (
        <button
          key={candidate}
          type="button"
          className={status === candidate ? 'chip chip--active' : 'chip'}
          aria-pressed={status === candidate}
          disabled={disabled === true}
          onClick={() => onChange(candidate)}
        >
          {STATUS_LABELS[candidate]}
        </button>
      ))}
    </div>
  );
}

export interface PaperRowProps {
  row: LibraryRow;
  selected: boolean;
  /**
   * In the tab order. Exactly one mounted row carries it — the selected row, or
   * the first mounted row while nothing is selected — so `Tab` lands in the
   * list and `j`/`k` can hand focus to the row they select.
   */
  tabbable: boolean;
  /** Checked for a bulk action; independent of the inspector selection. */
  checked: boolean;
  onSelect: (id: string) => void;
  onToggleChecked: (id: string) => void;
  /**
   * True when the table is scoped to an active project: the paper is already in
   * that project, so its row action offers another one.
   */
  projectScoped?: boolean;
  /**
   * Runs before the title link's own navigation, so a caller can settle a
   * pending write before the reader route takes over.
   */
  onBeforeOpen?: () => void;
  /**
   * The row's Edit action. It selects the paper and reveals the inspector, and
   * pressing it again on the selected row closes the inspector.
   */
  onEdit: (id: string) => void;
}

/** One fixed-height library row; the table renders only the visible window. */
export default function PaperRow({
  row,
  selected,
  tabbable,
  checked,
  onSelect,
  onToggleChecked,
  projectScoped = false,
  onBeforeOpen,
  onEdit,
}: PaperRowProps) {
  const title = row.title.length > 0 ? row.title : 'untitled paper';
  /**
   * Row descendants follow the roving tab stop: only the tabbable row's controls
   * are in the tab order, so one row costs one tab stop instead of four.
   */
  const controlTabIndex = tabbable ? 0 : -1;

  return (
    <tr
      className="library-row"
      data-row-id={row.id}
      tabIndex={tabbable ? 0 : -1}
      aria-current={selected ? 'true' : undefined}
      style={{
        height: LIBRARY_ROW_HEIGHT,
        cursor: 'pointer',
      }}
      onClick={() => onSelect(row.id)}
    >
      <td className="library-table__cell--select">
        <input
          type="checkbox"
          className="library-table__check"
          checked={checked}
          aria-label={`Select ${title}`}
          tabIndex={controlTabIndex}
          onChange={() => onToggleChecked(row.id)}
          onClick={(event) => event.stopPropagation()}
        />
      </td>
      <td className="table__title-cell library-table__cell--title">
        <Link
          className="source-title truncate"
          to={`/reader/${row.id}`}
          title={row.title}
          tabIndex={controlTabIndex}
          onClick={(event) => {
            event.stopPropagation();
            onBeforeOpen?.();
          }}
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
        </div>
      </td>
      <td className="library-table__cell--authors">
        <div className="source-authors truncate" title={row.authors}>
          {authorLine(row.authors)}
        </div>
      </td>
      <td className="cell-num library-table__cell--year">{row.year ?? '—'}</td>
      <td className="library-table__cell--venue">
        <div className="truncate" title={row.container ?? 'Unknown venue'}>
          {row.container ?? '—'}
        </div>
      </td>
      <td className="library-table__cell--status">
        <ReadingStatusChip status={row.readingStatus} />
      </td>
      <td className="library-table__cell--tags">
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
      <td className="library-table__cell--metadata">
        <div className="form-row library-row__actions" style={{ gap: 4, flexWrap: 'nowrap' }}>
          <button
            type="button"
            className="btn btn--sm"
            aria-label="Edit metadata"
            aria-pressed={selected}
            tabIndex={controlTabIndex}
            onClick={(event) => {
              event.stopPropagation();
              onEdit(row.id);
            }}
          >
            {selected ? 'Editing' : 'Edit'}
          </button>
          <AddToProjectButton
            sourceId={row.id}
            label={`Add ${row.title} to a project`}
            title={`Add ${row.title} to a project`}
            triggerText={projectScoped ? 'Add to another project' : 'Add to project'}
            compact
            align="end"
            tabIndex={controlTabIndex}
          />
        </div>
      </td>
    </tr>
  );
}
