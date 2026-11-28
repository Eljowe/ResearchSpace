/**
 * Tag rules shared by the library screen, the tag service, and the reader.
 *
 * The same rules are enforced in `src-tauri/src/db/tags.rs` and applied here
 * before a write so the UI can explain a rejection without a round trip: trim,
 * drop empties, dedupe case-insensitively (first spelling wins), keep at most
 * `TAG_LIMIT` tags, and keep each tag within `TAG_MAX_CHARS`.
 */

/**
 * Hard cap on tags per source; mirrors `TAG_LIMIT` in
 * `src-tauri/src/db/tags.rs` and the DDL CHECK on `sources.tags_json`.
 */
export const TAG_LIMIT = 50;

/**
 * Longest tag the writer accepts, in JavaScript string length; mirrors
 * `TAG_MAX_CHARS` in `src-tauri/src/db/tags.rs`. Reads of older, longer tags
 * stay valid. The client is slightly stricter than Rust for astral characters
 * (two UTF-16 units here, one scalar value there), which can only reject a
 * write Rust would have accepted.
 */
export const TAG_MAX_CHARS = 64;

/** Shown inline when the tag list is full. */
export const TAG_LIMIT_MESSAGE = `A paper can carry at most ${TAG_LIMIT} tags.`;

/** Shown inline when one tag is longer than the writer accepts. */
export const TAG_TOO_LONG_MESSAGE = `A tag is limited to ${TAG_MAX_CHARS} characters.`;

/** Shown inline when the typed tag is already on the paper. */
export const TAG_DUPLICATE_MESSAGE = 'That tag is already on this paper.';

export type AddTagOutcome = 'added' | 'duplicate' | 'limit' | 'too-long' | 'empty';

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
  if (trimmed.length > TAG_MAX_CHARS) {
    return { tags: current, outcome: 'too-long' };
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
 * Plans the union of a source's current tags with a list to add, such as a
 * brief's grounded tags offered as one-click additions.
 *
 * Both sides are normalised, so the result is ready to store. Only incoming
 * tags that are not already present are reported in `added`; when none are,
 * `outcome` is `duplicate`. A union over `TAG_LIMIT` returns `limit` with
 * nothing added, and any new tag over `TAG_MAX_CHARS` returns `too-long`; the
 * caller explains the cap instead of writing.
 */
export function planTagsToAdd(
  current: readonly string[],
  incoming: readonly string[],
): { tags: string[]; added: string[]; outcome: 'added' | 'duplicate' | 'limit' | 'too-long' } {
  const tags = normalizeTags(current);
  const wanted = normalizeTags(incoming);
  const seen = new Set(tags.map((tag) => tag.toLowerCase()));

  const added: string[] = [];
  for (const tag of wanted) {
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;

    seen.add(key);
    added.push(tag);
  }

  if (added.length === 0) {
    return { tags, added, outcome: 'duplicate' };
  }
  if (added.some((tag) => tag.length > TAG_MAX_CHARS)) {
    return { tags, added: [], outcome: 'too-long' };
  }
  if (tags.length + added.length > TAG_LIMIT) {
    return { tags, added: [], outcome: 'limit' };
  }

  return { tags: [...tags, ...added], added, outcome: 'added' };
}
