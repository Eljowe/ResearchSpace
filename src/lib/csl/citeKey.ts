import type { CslItem } from './types';

export function yearOf(item: CslItem): number | undefined {
  const issued = item.issued;
  if (issued === undefined) return undefined;
  if (typeof issued.year === 'number') return issued.year;
  const part = issued['date-parts']?.[0]?.[0];
  if (typeof part === 'number') return part;
  if (typeof issued.raw === 'string') {
    const match = issued.raw.match(/\d{4}/);
    const digits = match?.[0];
    if (digits !== undefined) return Number.parseInt(digits, 10);
  }
  return undefined;
}

function families(item: CslItem): string[] {
  const names = item.author ?? [];
  return names.map((name) => name.literal ?? name.family ?? '');
}

function asciiWord(value: string): string {
  const stripped = value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
  return stripped;
}

const STOPWORDS = new Set([
  'a',
  'an',
  'the',
  'on',
  'of',
  'in',
  'for',
  'and',
  'to',
  'with',
  'is',
  'are',
  'at',
  'by',
  'from',
  'as',
]);

interface CiteKeyParts {
  family: string;
  year: string;
  keyword: string;
}

function citeKeyParts(item: CslItem): CiteKeyParts {
  const firstAuthor = families(item)[0] ?? '';
  const family = asciiWord(firstAuthor) || 'anon';

  const year = yearOf(item);
  const yearPart = year === undefined ? 'nd' : String(year);

  const titleWords = (item.title ?? '').split(/\s+/);
  let keyword = '';
  for (const word of titleWords) {
    const cleaned = asciiWord(word);
    if (cleaned.length === 0) continue;
    if (STOPWORDS.has(word.toLowerCase())) continue;
    keyword = cleaned;
    break;
  }

  return { family, year: yearPart, keyword: keyword || 'untitled' };
}

function partsKey(parts: CiteKeyParts, suffix = ''): string {
  return `${parts.family}${parts.year}${suffix}${parts.keyword}`;
}

/** Stable `firstAuthorYearFirstWord` key, e.g. `vaswani2017attention`. */
export function citeKey(item: CslItem): string {
  return partsKey(citeKeyParts(item));
}

/** 0 -> `a`, 25 -> `z`, 26 -> `aa`, 27 -> `ab`; mirrors the Rust generator. */
function suffixLetters(index: number): string {
  let remaining = index;
  let letters = '';
  for (;;) {
    letters = String.fromCharCode(97 + (remaining % 26)) + letters;
    if (remaining < 26) return letters;
    remaining = Math.floor(remaining / 26) - 1;
  }
}

/**
 * The first cartesian key not in `taken`, with the collision suffix inserted
 * after the year and before the keyword (`vaswani2017aattention`), matching
 * `generate_cite_key` in `src-tauri/src/db/sources.rs`.
 */
export function uniqueCiteKey(item: CslItem, taken: Iterable<string>): string {
  const parts = citeKeyParts(item);
  const used = taken instanceof Set ? taken : new Set(taken);
  const base = partsKey(parts);
  if (!used.has(base)) return base;

  for (let index = 0; ; index += 1) {
    const candidate = partsKey(parts, suffixLetters(index));
    if (!used.has(candidate)) return candidate;
  }
}

/**
 * Deterministic keys for a collection, in input order. Later colliding items
 * get `a`, `b`, ... after the year, so a library whose stored keys are missing
 * (the browser seam) still exports one unique key per paper.
 */
export function uniqueCiteKeys(
  items: readonly CslItem[],
  taken: Iterable<string> = [],
): string[] {
  const used = new Set(taken);
  const keys: string[] = [];
  for (const item of items) {
    const key = uniqueCiteKey(item, used);
    used.add(key);
    keys.push(key);
  }
  return keys;
}
