/**
 * The library view held in the URL query.
 *
 * The app runs on a hash router, so the list's view state lives after the
 * route: `#/?sort=title&status=read&tag=nlp&sel=src-001`. `LibraryPage` reads
 * the query once on mount and writes it back after a settled interaction, so a
 * reload (or a shared link) restores the exact view.
 *
 * Every value is parsed with zod: an unknown sort, a status outside the enum, a
 * blank or over-long tag, or an id that is not a safe source id all fall back to
 * the default instead of reaching a service.
 */

import { z } from 'zod';
import { READING_STATUSES } from '../../lib/readingStatus';
import { librarySortSchema } from '../../services/contracts';
import { defaultSortOrder, type LibrarySort, type LibrarySortOrder } from './libraryModel';

/** Status filter values: "any status" plus the three reading states. */
export const LIBRARY_STATUS_FILTERS = ['all', ...READING_STATUSES] as const;
export type LibraryStatusFilter = (typeof LIBRARY_STATUS_FILTERS)[number];

export const libraryStatusFilterSchema = z.enum(LIBRARY_STATUS_FILTERS);

/**
 * A persisted selected id. The same shape the store accepts
 * (`SAFE_STORE_ID`): a UUIDv7 or a browser seed id such as `src-001`, but no
 * separators, dots or `..`.
 */
export const librarySelectedIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

/** A trimmed tag; anything longer than a stored tag is not a tag. */
export const libraryTagFilterSchema = z.string().trim().min(1).max(120);

/** Query keys, kept together so the writer cannot drift from the reader. */
export const LIBRARY_VIEW_PARAMS = {
  sort: 'sort',
  status: 'status',
  tag: 'tag',
  selected: 'sel',
} as const;

export interface LibraryView {
  sort: LibrarySort;
  /** Derived from `sort`: the control has no independent direction toggle. */
  order: LibrarySortOrder;
  status: LibraryStatusFilter;
  tag: string | null;
  selectedId: string | null;
}

export const DEFAULT_LIBRARY_VIEW: LibraryView = {
  sort: 'added',
  order: 'desc',
  status: 'all',
  tag: null,
  selectedId: null,
};

function read<T>(schema: z.ZodType<T>, value: string | null): T | null {
  if (value === null) return null;
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * Parses the query into a view. An absent or invalid value becomes its default;
 * an invalid sort also resets the direction to that sort's default.
 */
export function readLibraryView(params: URLSearchParams): LibraryView {
  const sort = read(librarySortSchema, params.get(LIBRARY_VIEW_PARAMS.sort));
  const status = read(libraryStatusFilterSchema, params.get(LIBRARY_VIEW_PARAMS.status));
  const tag = read(libraryTagFilterSchema, params.get(LIBRARY_VIEW_PARAMS.tag));
  const selectedId = read(librarySelectedIdSchema, params.get(LIBRARY_VIEW_PARAMS.selected));

  const resolvedSort = sort ?? DEFAULT_LIBRARY_VIEW.sort;
  return {
    sort: resolvedSort,
    order: defaultSortOrder(resolvedSort),
    status: status ?? DEFAULT_LIBRARY_VIEW.status,
    tag,
    selectedId,
  };
}

/**
 * Copies `current` and overwrites only the library's keys, so an unrelated
 * query parameter (a future `?ref=` link, say) survives a filter change.
 * Defaults are omitted to keep the URL short.
 */
export function withLibraryView(current: URLSearchParams, view: LibraryView): URLSearchParams {
  const next = new URLSearchParams(current);

  for (const key of Object.values(LIBRARY_VIEW_PARAMS)) next.delete(key);

  if (view.sort !== DEFAULT_LIBRARY_VIEW.sort) {
    next.set(LIBRARY_VIEW_PARAMS.sort, view.sort);
  }
  if (view.status !== DEFAULT_LIBRARY_VIEW.status) {
    next.set(LIBRARY_VIEW_PARAMS.status, libraryStatusFilterSchema.parse(view.status));
  }
  if (view.tag !== null) {
    const tag = libraryTagFilterSchema.safeParse(view.tag);
    if (tag.success) next.set(LIBRARY_VIEW_PARAMS.tag, tag.data);
  }
  if (view.selectedId !== null && librarySelectedIdSchema.safeParse(view.selectedId).success) {
    next.set(LIBRARY_VIEW_PARAMS.selected, view.selectedId);
  }

  return next;
}
