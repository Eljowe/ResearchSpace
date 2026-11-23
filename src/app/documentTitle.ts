/**
 * The window title, in one place.
 *
 * `documentTitleFor` names a route and `namedDocumentTitle` names the open
 * document on a surface that knows one (the paper in the reader, the note in
 * notes); both are pure and table-tested. `useDocumentTitle` applies a title
 * and puts the base title back when the surface unmounts, so the next surface
 * never inherits this one's name.
 */

import { useEffect } from 'react';

export const BASE_DOCUMENT_TITLE = 'researchSpace';

const SEPARATOR = ' — ';

/** The route table: first match wins, so `/` is exact and the rest prefix. */
interface RouteTitle {
  match: string;
  label: string;
}

const ROUTE_TITLES: readonly RouteTitle[] = [
  { match: '/reader', label: 'Reader' },
  { match: '/board', label: 'Board' },
  { match: '/notes', label: 'Notes' },
  { match: '/search', label: 'Search' },
  { match: '/settings', label: 'Settings' },
  // `/library` is the router's alias for `/`; name it so an old deep link does
  // not title the Library screen "Page not found".
  { match: '/library', label: 'Library' },
  { match: '/', label: 'Library' },
];

const NOT_FOUND_LABEL = 'Page not found';

export interface DocumentTitleInput {
  /** `location.pathname`; already decoded, never includes the query. */
  pathname: string;
  /** `location.search`, with or without the leading `?`. */
  search?: string;
}

/** `/reader/` and `/reader` are the same surface; `/` stays `/`. */
function normalizePathname(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, '');
  return trimmed.length === 0 ? '/' : trimmed;
}

function pathMatches(pathname: string, match: string): boolean {
  if (match === '/') return pathname === '/';
  return pathname === match || pathname.startsWith(`${match}/`);
}

/** The query behind `Search: <query>`; absent or blank means plain "Search". */
function searchQuery(search: string | undefined): string {
  if (search === undefined) return '';
  return (new URLSearchParams(search).get('q') ?? '').trim();
}

/**
 * The full window title for a location. An empty pathname (before the router
 * resolves one) and the splash window fall back to the bare app name, and an
 * unknown path says so instead of pretending to be the library.
 */
export function documentTitleFor({ pathname, search }: DocumentTitleInput): string {
  if (pathname.length === 0) return BASE_DOCUMENT_TITLE;
  const normalized = normalizePathname(pathname);
  if (normalized === '/splash') return BASE_DOCUMENT_TITLE;

  const route = ROUTE_TITLES.find((entry) => pathMatches(normalized, entry.match));
  if (route === undefined) return `${NOT_FOUND_LABEL}${SEPARATOR}${BASE_DOCUMENT_TITLE}`;

  if (route.match === '/search') {
    const query = searchQuery(search);
    return `${query.length > 0 ? `Search: ${query}` : route.label}${SEPARATOR}${BASE_DOCUMENT_TITLE}`;
  }

  return `${route.label}${SEPARATOR}${BASE_DOCUMENT_TITLE}`;
}

/**
 * The full title for a surface that names its open document: the first
 * candidate with visible text, else the surface's own label. Candidates are
 * tried in priority order, so a document that is still loading keeps the label
 * it started with instead of an empty title.
 */
export function namedDocumentTitle(
  names: readonly (string | null | undefined)[],
  fallbackLabel: string,
): string {
  const name = names.map((candidate) => (candidate ?? '').trim()).find((text) => text.length > 0);
  return `${name ?? fallbackLabel}${SEPARATOR}${BASE_DOCUMENT_TITLE}`;
}

/**
 * Apply a document title while the surface is mounted and restore the base
 * title on cleanup, so the next surface never inherits this one's name.
 */
export function useDocumentTitle(title: string): void {
  useEffect(() => {
    document.title = title;
    return () => {
      document.title = BASE_DOCUMENT_TITLE;
    };
  }, [title]);
}
