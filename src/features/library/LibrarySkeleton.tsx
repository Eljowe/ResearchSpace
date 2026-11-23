/**
 * Placeholder rows for the first desktop load.
 *
 * The real table keeps its header and column contract, so the skeleton uses the
 * same cell classes: the venue and tag cells disappear at narrow widths exactly
 * as their real counterparts do, and every row is one `LIBRARY_ROW_HEIGHT` tall.
 * Rows are aria-hidden; the page announces "Loading papers…" once instead.
 */

import { LIBRARY_ROW_HEIGHT } from './libraryModel';

export interface LibrarySkeletonRowsProps {
  /** Rows to draw; `skeletonRowCount(viewportHeight)` gives the window's count. */
  count: number;
}

function Bar({ width }: { width: string }) {
  return <span className="library-skeleton__bar" style={{ width }} />;
}

export function LibrarySkeletonRows({ count }: LibrarySkeletonRowsProps) {
  return (
    <>
      {Array.from({ length: count }, (_, index) => (
        <tr
          key={index}
          className="library-row library-skeleton"
          aria-hidden="true"
          style={{ height: LIBRARY_ROW_HEIGHT }}
        >
          <td className="library-table__cell--select">
            <span className="library-skeleton__box" />
          </td>
          <td className="library-table__cell--title">
            <Bar width="58%" />
            <span className="library-skeleton__bar library-skeleton__bar--short" />
          </td>
          <td className="library-table__cell--authors">
            <Bar width="72%" />
          </td>
          <td className="library-table__cell--year">
            <Bar width="28px" />
          </td>
          <td className="library-table__cell--venue">
            <Bar width="64%" />
          </td>
          <td className="library-table__cell--status">
            <span className="library-skeleton__pill" />
          </td>
          <td className="library-table__cell--tags">
            <Bar width="36px" />
          </td>
          <td className="library-table__cell--metadata">
            <Bar width="84px" />
          </td>
        </tr>
      ))}
    </>
  );
}
