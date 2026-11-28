/**
 * The library's tag filter.
 *
 * The tag rules themselves live in `src/lib/tags.ts` so the services and the
 * reader can import them without reaching into this feature; they are
 * re-exported here so the library UI keeps one import for everything it needs.
 * Tag matching for the filter is case-insensitive but otherwise exact: `JSON`
 * finds `json`, not `json-ld`.
 */

export {
  TAG_DUPLICATE_MESSAGE,
  TAG_LIMIT,
  TAG_LIMIT_MESSAGE,
  TAG_MAX_CHARS,
  TAG_TOO_LONG_MESSAGE,
  addTag,
  hasTag,
  normalizeTags,
  planTagsToAdd,
  removeTag,
} from '../../lib/tags';
export type { AddTagOutcome, AddTagResult } from '../../lib/tags';

/** Case-insensitive identity of one tag; the stored spelling is preserved. */
function tagKey(tag: string): string {
  return tag.trim().toLowerCase();
}

/**
 * Distinct tags across `items`, first spelling wins and sorted by their
 * lowercase key so the filter row keeps a stable order.
 */
export function distinctTags<T>(
  items: readonly T[],
  readTags: (item: T) => readonly string[],
): string[] {
  const unique = new Map<string, string>();

  for (const item of items) {
    for (const tag of readTags(item)) {
      const trimmed = tag.trim();
      if (trimmed.length === 0) continue;

      const key = trimmed.toLowerCase();
      if (!unique.has(key)) unique.set(key, trimmed);
    }
  }

  return [...unique.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([, tag]) => tag);
}

/**
 * Filters items by one tag, case-insensitively. A null or blank tag means
 * "no tag filter" and returns everything.
 */
export function filterByTag<T>(
  items: readonly T[],
  tag: string | null,
  readTags: (item: T) => readonly string[],
): T[] {
  const key = tag === null ? '' : tagKey(tag);
  if (key.length === 0) return [...items];

  return items.filter((item) => readTags(item).some((candidate) => tagKey(candidate) === key));
}
