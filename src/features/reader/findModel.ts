/**
 * In-document find: pure, case- and diacritic-insensitive matching with
 * original-text offsets, a match cap and index helpers (UX 15).
 *
 * Matching runs over a folded copy of the document in which every code point is
 * decomposed (NFD), stripped of combining marks and lowercased. A parallel
 * origin map records the original code-unit range of every folded character, so
 * a match in folded space projects back onto `docText` and can be fed to
 * `rectsForRange` (or the stub's `data-stub-start` ranges) unchanged.
 */

export interface FindMatch {
  /** Start offset in the original text (inclusive). */
  start: number;
  /** End offset in the original text (exclusive). */
  end: number;
}

/** Painted and counted matches stop here; the input keeps working past it. */
export const FIND_MATCH_LIMIT = 200;

const MARKS = /\p{M}+/gu;

/** Fold one code point to its accent-free, lowercase search form. */
function foldChar(ch: string): string {
  return ch.normalize('NFD').replace(MARKS, '').toLowerCase();
}

interface FoldedText {
  text: string;
  /** Original start offset of every folded code unit. */
  starts: number[];
  /** Original end offset of every folded code unit. */
  ends: number[];
}

function fold(text: string): FoldedText {
  let folded = '';
  const starts: number[] = [];
  const ends: number[] = [];
  let offset = 0;

  // `for...of` walks code points; `offset` stays in UTF-16 code units so the
  // projected ranges line up with `docText` and the layout items.
  for (const ch of text) {
    const value = foldChar(ch);
    for (let index = 0; index < value.length; index += 1) {
      starts.push(offset);
      ends.push(offset + ch.length);
    }
    folded += value;
    offset += ch.length;
  }

  return { text: folded, starts, ends };
}

/**
 * Every non-overlapping match of `query` in `text`, at most `limit` of them.
 * An empty query yields no matches; matches carry original offsets.
 */
export function findInText(text: string, query: string, limit = FIND_MATCH_LIMIT): FindMatch[] {
  const needle = fold(query.trim()).text;
  if (needle.length === 0 || text.length === 0) return [];

  const cap = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : FIND_MATCH_LIMIT;
  if (cap === 0) return [];

  const haystack = fold(text);
  const matches: FindMatch[] = [];
  let from = 0;

  while (matches.length < cap) {
    const found = haystack.text.indexOf(needle, from);
    if (found === -1) break;

    const start = haystack.starts[found];
    const end = haystack.ends[found + needle.length - 1];
    if (start !== undefined && end !== undefined) matches.push({ start, end });
    // Advance by the whole needle so matches never overlap.
    from = found + needle.length;
  }

  return matches;
}

export type FindDirection = 'next' | 'previous';

/**
 * Index of the match after `current`, wrapping at both ends. A missing or stale
 * index starts at the first match going forward and the last going back; an
 * empty result is -1.
 */
export function nextIndex(current: number, total: number, direction: FindDirection): number {
  if (!Number.isFinite(total) || total <= 0) return -1;

  const count = Math.floor(total);
  if (!Number.isFinite(current) || current < 0 || current >= count) {
    return direction === 'previous' ? count - 1 : 0;
  }

  const offset = direction === 'previous' ? -1 : 1;
  return (Math.floor(current) + offset + count) % count;
}

/** `3 of 12` for a live result; `No matches` when the query found nothing. */
export function findStatusLabel(activeIndex: number, total: number): string {
  if (!Number.isFinite(total) || total <= 0) return 'No matches';

  const count = Math.floor(total);
  const index = Number.isFinite(activeIndex)
    ? Math.min(count - 1, Math.max(0, Math.floor(activeIndex)))
    : 0;
  return `${index + 1} of ${count}`;
}
