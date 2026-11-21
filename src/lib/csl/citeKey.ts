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

/** Stable `firstAuthorYearFirstWord` key, e.g. `vaswani2017attention`. */
export function citeKey(item: CslItem): string {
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

  return `${family}${yearPart}${keyword || 'untitled'}`;
}
