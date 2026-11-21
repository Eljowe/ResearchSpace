/**
 * Tag rules and the library tag filter.
 *
 * The same rules are enforced in `src-tauri/src/db/tags.rs` and repeated here
 * before a write so the UI can explain a rejection without a round trip:
 * trim, drop empties, dedupe case-insensitively (first spelling wins), and keep
 * at most `TAG_LIMIT` tags. Tag matching for the filter is case-insensitive but
 * otherwise exact: `JSON` finds `json`, not `json-ld`.
 */

import { TAG_LIMIT } from '../../services/contracts';

/** Shown inline when the tag list is full. */
export const TAG_LIMIT_MESSAGE = `A paper can carry at most ${TAG_LIMIT} tags.`;

/** Shown inline when the typed tag is already on the paper. */
export const TAG_DUPLICATE_MESSAGE = 'That tag is already on this paper.';

export type AddTagOutcome = 'added' | 'duplicate' | 'limit' | 'empty';

export interface AddTagResult {
  /** The list to store; unchanged for `duplicate`, `limit`, and `empty`. */
  tags: string[];
  outcome: AddTagOutcome;
}

/** Case-insensitive identity of one tag; the stored spelling is preserved. */
function tagKey(tag: string): string {
  return tag.trim().toLowerCase();
}

/** Trims each tag, drops empties, and removes case-insensitive duplicates. */
export function normalizeTags(tags: readonly string[]): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];

  for (const tag of tags) {
    const trimmed = tag.trim();
    if (trimmed.length === 0) continue;

    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;

    seen.add(key);
    normalized.push(trimmed);
  }

  return normalized;
}

/** True when `candidate` is on the list, ignoring case and surrounding space. */
export function hasTag(tags: readonly string[], candidate: string): boolean {
  const key = tagKey(candidate);
  return key.length > 0 && tags.some((tag) => tagKey(tag) === key);
}

/**
 * Appends one tag, reporting why nothing was added.
 *
 * `limit` is checked after normalisation, so duplicates never push a full list
 * over the cap.
 */
export function addTag(tags: readonly string[], candidate: string): AddTagResult {
  const current = [...tags];
  const trimmed = candidate.trim();

  if (trimmed.length === 0) {
    return { tags: current, outcome: 'empty' };
  }
  if (hasTag(current, trimmed)) {
    return { tags: current, outcome: 'duplicate' };
  }
  if (normalizeTags(current).length >= TAG_LIMIT) {
    return { tags: current, outcome: 'limit' };
  }

  return { tags: [...current, trimmed], outcome: 'added' };
}

/** Removes one tag case-insensitively; an absent tag changes nothing. */
export function removeTag(tags: readonly string[], candidate: string): string[] {
  const key = tagKey(candidate);
  return tags.filter((tag) => tagKey(tag) !== key);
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
