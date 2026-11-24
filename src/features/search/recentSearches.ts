/**
 * Recent search queries for the empty search screen.
 *
 * The list is not server state: it is a small, local convenience remembered in
 * `localStorage` under one versioned key. Only a submitted query is recorded
 * (`SearchPage`'s form submit and the suggestion chips), never the debounced
 * draft, so half-typed text cannot enter the list. Parsing is total: a
 * malformed entry, or storage that is missing or blocked, degrades to `[]`
 * instead of breaking the page.
 */

export const RECENT_SEARCH_KEY = 'researchSpace.search.recent.v1';
export const RECENT_SEARCH_LIMIT = 8;
export const RECENT_SEARCH_MAX_CHARS = 120;

/**
 * Normalises a stored value into the renderable list: strings only, trimmed,
 * non-empty, within the character cap, deduped case-insensitively, capped at
 * the limit. Anything that is not an array yields `[]`.
 */
export function parseRecentSearches(value: unknown): string[] {
  if (!Array.isArray(value)) return [];

  const seen = new Set<string>();
  const queries: string[] = [];

  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const query = entry.trim();
    if (query.length === 0 || query.length > RECENT_SEARCH_MAX_CHARS) continue;
    const key = query.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    queries.push(query);
    if (queries.length === RECENT_SEARCH_LIMIT) break;
  }

  return queries;
}

/**
 * Puts a submitted query first, removing any case-insensitive match of it, and
 * caps the list. A blank or over-long query changes nothing. The input array is
 * never mutated.
 */
export function addRecentSearch(list: readonly string[], query: string): string[] {
  const trimmed = query.trim();
  if (trimmed.length === 0 || trimmed.length > RECENT_SEARCH_MAX_CHARS) return [...list];

  const key = trimmed.toLowerCase();
  const kept = list.filter((entry) => entry.trim().toLowerCase() !== key);
  return [trimmed, ...kept].slice(0, RECENT_SEARCH_LIMIT);
}

/** The DOM storage shape used here; a test or a browser may supply it. */
type SearchStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/**
 * Resolves `localStorage` without throwing. It is absent under the node test
 * environment and can throw on access when storage is blocked.
 */
function resolveStorage(): SearchStorage | null {
  try {
    const candidate: unknown = globalThis.localStorage;
    if (typeof candidate !== 'object' || candidate === null) return null;
    return candidate as SearchStorage; // narrowed to an object above; only these three members are read
  } catch {
    return null;
  }
}

/** Reads the list; malformed JSON or unreadable storage yields `[]`. */
export function readRecentSearches(): string[] {
  const storage = resolveStorage();
  if (storage === null) return [];

  try {
    const raw = storage.getItem(RECENT_SEARCH_KEY);
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    return parseRecentSearches(parsed);
  } catch {
    return [];
  }
}

/** Replaces the stored list; an empty list removes the key. */
export function writeRecentSearches(list: readonly string[]): void {
  const storage = resolveStorage();
  if (storage === null) return;

  const queries = parseRecentSearches(list);
  try {
    if (queries.length === 0) storage.removeItem(RECENT_SEARCH_KEY);
    else storage.setItem(RECENT_SEARCH_KEY, JSON.stringify(queries));
  } catch {
    // Storage full or blocked: the page still works without remembering.
  }
}

/** Drops the list and its storage key. */
export function clearRecentSearches(): void {
  const storage = resolveStorage();
  if (storage === null) return;

  try {
    storage.removeItem(RECENT_SEARCH_KEY);
  } catch {
    // Storage blocked: there is nothing this page can clear.
  }
}
