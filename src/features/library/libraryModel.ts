/**
 * Pure model for the library list: row projection, filter composition, sort,
 * and the fixed-height window used by the virtualised table.
 *
 * `LibraryPage` applies these functions in browser mode; `src/services/sources`
 * uses them for the browser fallback. The desktop path asks `sources_list` to
 * do the same filter/sort in SQLite, so both paths share this file's semantics.
 */

import type { Source } from '../../lib/db/types';
import { legacyReadingStatus, type ReadingStatus } from '../../lib/readingStatus';

export type LibrarySort = 'added' | 'year' | 'title' | 'lastRead';
export type LibrarySortOrder = 'asc' | 'desc';

/** Fixed row height in CSS pixels; the windowing math assumes it. */
export const LIBRARY_ROW_HEIGHT = 64;
/** Rows rendered on each side of the visible window. */
export const LIBRARY_OVERSCAN = 5;

/** Direction the sort control uses when the key changes. */
export function defaultSortOrder(sort: LibrarySort): LibrarySortOrder {
  return sort === 'title' ? 'asc' : 'desc';
}

/** One row of the library table, matching `sourceListRowSchema`. */
export interface LibraryRow {
  id: string;
  title: string;
  /** `authors_text`: `family` joined by `; `. */
  authors: string;
  year: number | null;
  container: string | null;
  /** Stored `abstract`, for the board card's summary; never searched. */
  abstract: string | null;
  /** Stored `url`, for the board card's origin line; never searched. */
  url: string | null;
  readingStatus: ReadingStatus;
  citeKey: string;
  tags: string[];
  metadataIncomplete: boolean;
  addedAt: string;
  /** When the reader last opened the paper; null means never read. */
  lastReadAt: string | null;
}

/** Reads overrides from UI overlays (saved tags, manual status, opens) or the source. */
export interface LibraryRowOptions {
  readTags?: (source: Source) => readonly string[];
  readReadingStatus?: (source: Source) => ReadingStatus;
  /** Last-read timestamp from the session overlay; null means never read. */
  readLastReadAt?: (source: Source) => string | null;
}

/** Projects one repository source into the list row shape. */
export function rowFromSource(
  source: Source,
  readingStatus: ReadingStatus,
  tags: readonly string[] = source.tags,
  lastReadAt: string | null = null,
): LibraryRow {
  const container = source.venue.trim();
  const hasIdentifier = container.length > 0 || (source.doi ?? '').trim().length > 0;

  return {
    id: source.id,
    title: source.title,
    authors: source.authors.join('; '),
    year: source.year,
    container: container.length > 0 ? container : null,
    abstract: source.abstract ?? null,
    url: source.url ?? null,
    readingStatus,
    citeKey: source.id,
    tags: [...tags],
    metadataIncomplete: source.authors.length === 0 || source.year === null || !hasIdentifier,
    addedAt: source.addedAt,
    lastReadAt,
  };
}

/** Builds list rows from repository sources with the caller's overlays. */
export function buildLibraryRows(
  sources: readonly Source[],
  options: LibraryRowOptions = {},
): LibraryRow[] {
  const readTags = options.readTags ?? ((source: Source) => source.tags);
  const readStatus = options.readReadingStatus ?? legacyReadingStatus;
  const readLastReadAt = options.readLastReadAt ?? (() => null);

  return sources.map((source) =>
    rowFromSource(source, readStatus(source), readTags(source), readLastReadAt(source)),
  );
}

/**
 * Narrows the library to the active project's papers without letting a switch
 * flash the whole library. While the membership read is in flight the previous
 * set still filters (or nothing, when there is no previous set); a failed read
 * shows no papers rather than falling back to every paper in the library.
 */
export function scopeSourcesToProject<T extends { id: string }>(
  sources: readonly T[],
  activeProjectId: string | null,
  activeMembers: ReadonlySet<string> | null,
  membersStatus: 'loading' | 'ready' | 'failed',
): readonly T[] {
  if (activeProjectId === null) return sources;
  if (membersStatus === 'failed') return [];
  if (activeMembers === null) return [];
  return sources.filter((source) => activeMembers.has(source.id));
}

export interface LibraryRowFilter {
  /** Null or undefined means "any status". */
  readingStatus?: ReadingStatus | null;
  /** Case-insensitive exact tag; null or blank means "any tag". */
  tag?: string | null;
}

/** Filters by status and tag; the two compose with AND. */
export function filterLibraryRows(
  rows: readonly LibraryRow[],
  filter: LibraryRowFilter = {},
): LibraryRow[] {
  const status = filter.readingStatus ?? null;
  const tag = (filter.tag ?? '').trim().toLowerCase();

  return rows.filter((row) => {
    if (status !== null && row.readingStatus !== status) return false;
    if (tag.length > 0 && !row.tags.some((candidate) => candidate.trim().toLowerCase() === tag)) {
      return false;
    }
    return true;
  });
}

function compareIds(left: LibraryRow, right: LibraryRow): number {
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

function compareText(left: string, right: string): number {
  const leftKey = left.toLowerCase();
  const rightKey = right.toLowerCase();
  return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
}

/**
 * Sorts rows. A missing year or last-read timestamp always sorts last, in both
 * directions, so an undated import or a never-read paper never interrupts the
 * scan at one end.
 */
export function sortLibraryRows(
  rows: readonly LibraryRow[],
  sort: LibrarySort,
  order: LibrarySortOrder,
): LibraryRow[] {
  const direction = order === 'asc' ? 1 : -1;

  return [...rows].sort((left, right) => {
    let comparison: number;
    if (sort === 'year') {
      if (left.year === null && right.year === null) comparison = 0;
      else if (left.year === null) return 1;
      else if (right.year === null) return -1;
      else comparison = (left.year - right.year) * direction;
    } else if (sort === 'lastRead') {
      if (left.lastReadAt === null && right.lastReadAt === null) comparison = 0;
      else if (left.lastReadAt === null) return 1;
      else if (right.lastReadAt === null) return -1;
      else
        comparison =
          left.lastReadAt < right.lastReadAt
            ? -direction
            : left.lastReadAt > right.lastReadAt
              ? direction
              : 0;
    } else if (sort === 'title') {
      comparison = compareText(left.title, right.title) * direction;
    } else {
      comparison = compareText(left.addedAt, right.addedAt) * direction;
    }

    return comparison !== 0 ? comparison : compareIds(left, right);
  });
}

export interface RowWindowInput {
  scrollTop: number;
  viewportHeight: number;
  /** Fixed row height in CSS pixels. */
  rowHeight: number;
  total: number;
  /** Extra rows rendered on each side of the visible window. */
  overscan?: number;
}

/**
 * A contiguous slice of rows. `start` is inclusive and `end` exclusive; an
 * empty list is `{ start: 0, end: 0 }`. `offset` is the pixel height of the
 * spacer above the slice, `totalHeight` the full scroll height.
 */
export interface RowWindow {
  start: number;
  end: number;
  offset: number;
  totalHeight: number;
}

function nonNegative(value: number, fallback = 0): number {
  return Number.isFinite(value) ? Math.max(0, value) : fallback;
}

/**
 * Rows intersecting the viewport, expanded by `overscan` on both sides.
 *
 * The mounted count is bounded by `ceil(viewportHeight / rowHeight) +
 * 2 * overscan`, independent of `total`, which is what lets a 2,000-row library
 * scroll without mounting every row. Degenerate geometry resolves
 * deterministically: a non-positive row height is treated as 1 px and an empty
 * list yields an empty window.
 */
export function visibleRowRange(input: RowWindowInput): RowWindow {
  const total = Math.floor(nonNegative(input.total));
  if (total === 0) return { start: 0, end: 0, offset: 0, totalHeight: 0 };

  const rowHeight = nonNegative(input.rowHeight, 1) || 1;
  const scrollTop = nonNegative(input.scrollTop);
  const viewport = nonNegative(input.viewportHeight);
  const overscan = Math.floor(nonNegative(input.overscan ?? 0));

  const firstVisible = Math.min(total - 1, Math.floor(scrollTop / rowHeight));
  const visibleCount = Math.max(1, Math.ceil(viewport / rowHeight));
  const lastVisible = Math.min(total - 1, firstVisible + visibleCount - 1);

  const start = Math.max(0, firstVisible - overscan);
  const end = Math.min(total, lastVisible + overscan + 1);

  return {
    start,
    end,
    offset: start * rowHeight,
    totalHeight: total * rowHeight,
  };
}

export interface SettledRowScrollInput extends Omit<RowWindowInput, 'scrollTop'> {
  /** Offset currently held in state. */
  previous: number;
  /** Offset just read from the scroll container. */
  next: number;
}

/**
 * The offset worth storing after a scroll event: `next` only when it moves the
 * mounted row window, otherwise `previous`.
 *
 * `LibraryPage` derives the virtual window and both spacers from this state, so
 * an unchanged window means an unchanged render; returning the old offset lets
 * React bail out instead of re-rendering the table on every scroll pixel.
 */
export function settledRowScrollTop(input: SettledRowScrollInput): number {
  const previous = nonNegative(input.previous);
  const next = nonNegative(input.next);
  if (previous === next) return previous;

  const geometry = {
    viewportHeight: input.viewportHeight,
    rowHeight: input.rowHeight,
    total: input.total,
    overscan: input.overscan,
  };
  const before = visibleRowRange({ ...geometry, scrollTop: previous });
  const after = visibleRowRange({ ...geometry, scrollTop: next });
  return before.start === after.start && before.end === after.end ? previous : next;
}

/**
 * Placeholder rows that fill the table while the first desktop page loads, so
 * the skeleton ends where the real rows begin. Bounded both ways: a huge window
 * never draws more than 12 empty rows and a tiny one still shows 3.
 */
export function skeletonRowCount(viewportHeight: number): number {
  const height = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 600;
  return Math.min(12, Math.max(3, Math.ceil(height / LIBRARY_ROW_HEIGHT)));
}

/** Next selection index for `j`/`k`; -1 when the list is empty. */
export function nextRowIndex(current: number, delta: number, total: number): number {
  if (total <= 0) return -1;
  const base = Number.isFinite(current) && current >= 0 ? Math.floor(current) : -1;
  return Math.min(total - 1, Math.max(0, base + Math.floor(delta)));
}

/** A list keyboard command, already resolved to the row it acts on. */
export type LibraryCommand =
  | { kind: 'move'; from: string | null; delta: 1 | -1 }
  | { kind: 'check'; id: string }
  | { kind: 'open'; id: string }
  | { kind: 'none' };

export interface LibraryCommandInput {
  key: string;
  /** The row holding the focus, or null when the event came from outside one. */
  focusedRowId: string | null;
  /** The inspector's paper; null after Escape or a close. */
  selectedId: string | null;
  /** True when the focus sits on a row control (title link, checkbox, Edit). */
  controlFocused: boolean;
}

/**
 * Maps one list keydown to the row it acts on.
 *
 * `j`/`k`, `x`, `Enter` and `o` follow the focused row first and fall back to
 * the selection, so the list still answers after a deselection, when nothing is
 * selected but the first row holds the tab stop. A focused control keeps
 * `Enter` and `o`: on the title link they follow it, on `Edit` they edit, and
 * neither should also open the reader.
 */
export function libraryCommand(input: LibraryCommandInput): LibraryCommand {
  const rowId = input.focusedRowId ?? input.selectedId;

  if (input.key === 'j' || input.key === 'k') {
    return { kind: 'move', from: rowId, delta: input.key === 'j' ? 1 : -1 };
  }

  if (input.key === 'x') {
    return rowId === null ? { kind: 'none' } : { kind: 'check', id: rowId };
  }

  if (input.key === 'Enter' || input.key === 'o') {
    if (input.controlFocused || rowId === null) return { kind: 'none' };
    return { kind: 'open', id: rowId };
  }

  return { kind: 'none' };
}
