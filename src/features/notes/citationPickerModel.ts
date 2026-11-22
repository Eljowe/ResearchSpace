/**
 * Citation picker model (TASKS M3-04).
 *
 * Pure and synchronous: ranking over the library, inserting a Markdown citation
 * marker at a caret, and the key bookkeeping the editor needs for duplicate and
 * unknown-key checks. The picker component stays thin; every rule here has a
 * table-driven unit test in `tests/unit/notes/citationPicker.test.ts`.
 */

/** One library paper as the picker and note editor see it. */
export interface CitationSource {
  id: string;
  /** Stored `sources.cite_key` on desktop, or the canonical derivation in a browser. */
  citeKey: string;
  title: string;
  authors: readonly string[];
  year: number | null;
}

/** Whether the library source list behind the picker is usable. */
export type CitationSourcesStatus = 'loading' | 'ready' | 'failed';

export interface InsertCitationResult {
  body: string;
  /** Caret after the inserted marker, including any separating space. */
  nextCaret: number;
}

/* Ranking weights. Field priority is enforced by the weights themselves: a
 * title hit always beats an author hit, which beats a cite-key hit, which
 * beats a year hit. Each weight is scaled so the small position/exactness
 * bonuses can never leapfrog a stronger field. */
const TITLE_WEIGHT = 8;
const AUTHOR_WEIGHT = 5;
const CITE_KEY_WEIGHT = 3;
const YEAR_WEIGHT = 2;
const WEIGHT_SCALE = 10;

function splitWords(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length > 0);
}

/** Score a query term as a case-insensitive prefix of a word in `value`. */
function wordPrefixScore(value: string, term: string, weight: number): number {
  const words = splitWords(value);
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (word === undefined || !word.startsWith(term)) continue;
    const positionBonus = Math.max(0, 2 - index);
    const exactBonus = word === term ? 1 : 0;
    return weight * WEIGHT_SCALE + positionBonus + exactBonus;
  }
  return 0;
}

function citeKeyScore(citeKey: string, term: string): number {
  const key = citeKey.toLowerCase();
  if (!key.includes(term)) return 0;
  const positionBonus = key.startsWith(term) ? 2 : 0;
  return CITE_KEY_WEIGHT * WEIGHT_SCALE + positionBonus;
}

/** Best field hit for one term; zero means the term is absent. */
function termScore(source: CitationSource, term: string): number {
  const title = wordPrefixScore(source.title, term, TITLE_WEIGHT);
  if (title > 0) return title;

  let authors = 0;
  for (const author of source.authors) {
    authors = Math.max(authors, wordPrefixScore(author, term, AUTHOR_WEIGHT));
  }
  if (authors > 0) return authors;

  const key = citeKeyScore(source.citeKey, term);
  if (key > 0) return key;

  if (source.year !== null && String(source.year).startsWith(term)) {
    return YEAR_WEIGHT * WEIGHT_SCALE;
  }
  return 0;
}

/**
 * Rank library sources against `query`.
 *
 * Terms are split on whitespace and every term must match one of title,
 * authors, cite key or year (AND semantics). Matching is case-insensitive and
 * word-prefix based: `att` matches `Attention`, `tention` does not match a
 * title word. An empty or punctuation-only query returns the sources in their
 * original order; ties keep that order too.
 */
export function searchSources(sources: readonly CitationSource[], query: string): CitationSource[] {
  const terms = splitWords(query);
  if (terms.length === 0) return [...sources];

  const scored: Array<{ source: CitationSource; score: number; order: number }> = [];
  sources.forEach((source, order) => {
    let score = 0;
    for (const term of terms) {
      const hit = termScore(source, term);
      if (hit === 0) {
        score = 0;
        break;
      }
      score += hit;
    }
    if (score > 0) scored.push({ source, score, order });
  });

  scored.sort((a, b) => b.score - a.score || a.order - b.order);
  return scored.map((entry) => entry.source);
}

/**
 * Canonicalise the optional locator. `12` becomes `p. 12`; `pp. 12-14` keeps
 * its range; free text such as `Section 3` is kept as typed. Empty input means
 * no locator.
 */
export function normalizeLocator(locator: string | null | undefined): string | null {
  if (locator === null || locator === undefined) return null;
  const text = locator.trim().replace(/\s+/g, ' ');
  if (text.length === 0) return null;

  const styled = /^(p{1,2})\.\s*(.*)$/i.exec(text);
  if (styled !== null) {
    const prefix = (styled[1] ?? 'p').toLowerCase() === 'pp' ? 'pp.' : 'p.';
    const rest = (styled[2] ?? '').trim();
    return rest.length > 0 ? `${prefix} ${rest}` : prefix;
  }
  if (/^\d/.test(text)) return `p. ${text}`;
  return text;
}

/** The marker itself, e.g. `[@key]` or `[@key, p. 12]`. */
export function formatCitation(key: string, locator?: string | null): string {
  const normalized = normalizeLocator(locator);
  return normalized === null ? `[@${key}]` : `[@${key}, ${normalized}]`;
}

function clampCaret(value: number, length: number): number {
  if (!Number.isFinite(value)) return length;
  return Math.min(Math.max(0, Math.trunc(value)), length);
}

const OPENING_PUNCTUATION = /[([{]/;
const CLOSING_PUNCTUATION = /[.,;:!?)\]}'"]/;

/**
 * Insert a citation marker at `caretIndex`.
 *
 * Spaces are added only when the surrounding text needs them: a leading space
 * after a word, a trailing space before another word, and none against
 * whitespace or existing punctuation. The returned caret lands after the whole
 * insertion so typing can continue without moving the cursor.
 */
export function insertCitation(
  body: string,
  caretIndex: number,
  key: string,
  locator?: string | null,
): InsertCitationResult {
  const index = clampCaret(caretIndex, body.length);
  const marker = formatCitation(key, locator);
  const before = body.slice(0, index);
  const after = body.slice(index);

  const previous = before.at(-1);
  const next = after.at(0);
  const lead =
    previous !== undefined && !/\s/.test(previous) && !OPENING_PUNCTUATION.test(previous)
      ? ' '
      : '';
  const trail =
    next !== undefined && !/\s/.test(next) && !CLOSING_PUNCTUATION.test(next) ? ' ' : '';

  const insertion = `${lead}${marker}${trail}`;
  return { body: `${before}${insertion}${after}`, nextCaret: index + insertion.length };
}

/** Every distinct citation key in `body`, in first-appearance order. */
export function knownKeys(body: string): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const match of body.matchAll(/\[@([^,\]\s]+)/g)) {
    const key = match[1];
    if (key !== undefined && key.length > 0) keys.add(key);
  }
  return keys;
}

/** True when `key` is already cited in `body`; locators are ignored. */
export function wouldDuplicate(body: string, key: string): boolean {
  return knownKeys(body).has(key);
}

/** Cited keys that no source in `knownSources` provides, in body order. */
export function unknownKeys(body: string, knownSources: readonly CitationSource[]): string[] {
  const known = new Set(knownSources.map((source) => source.citeKey));
  return [...knownKeys(body)].filter((key) => !known.has(key));
}
