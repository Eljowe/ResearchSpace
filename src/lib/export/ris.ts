import { yearOf } from '../csl/citeKey';
import type { CslName } from '../csl/types';
import { exportKey, singleLine, type ExportItem } from './bibtex';

/**
 * CSL type -> RIS `TY`. A report is `RPRT` (`docs/EXPORT.md` section 3 and the
 * RIS specification); every unknown type falls back to `GEN`.
 */
const RIS_TYPES: Record<string, string> = {
  'article-journal': 'JOUR',
  'paper-conference': 'CONF',
  'proceedings-article': 'CONF',
  chapter: 'CHAP',
  book: 'BOOK',
  report: 'RPRT',
  techreport: 'RPRT',
  article: 'GEN',
  preprint: 'GEN',
};

/** RIS tags are two letters, two spaces, a hyphen, a space, then the value. */
function tag(name: string, value: string): string {
  return `${name}  - ${singleLine(value)}`;
}

function clean(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = singleLine(value);
  return trimmed.length > 0 ? trimmed : undefined;
}

function risName(name: CslName): string | undefined {
  const literal = clean(name.literal);
  if (literal !== undefined) return literal;

  const family = clean(name.family) ?? '';
  const given = clean(name.given) ?? '';
  if (family.length === 0) return clean(given);
  return given.length > 0 ? `${family}, ${given}` : family;
}

const DOI_URL_PREFIX = /^https?:\/\/(?:dx\.)?doi\.org\//i;

function bareDoi(value: string): string {
  return value.replace(DOI_URL_PREFIX, '').trim();
}

/** `123-145` -> SP 123 / EP 145; a single token stays in SP. */
interface PageRange {
  start: string;
  end?: string;
}

function splitPageRange(page: string | undefined): PageRange | undefined {
  const value = clean(page);
  if (value === undefined) return undefined;

  const range = /^([A-Za-z]?\d+)\s*[-\u2013\u2014]+\s*([A-Za-z]?\d+)$/.exec(value);
  const start = range?.[1];
  const end = range?.[2];
  if (start !== undefined && end !== undefined) return { start, end };
  // Single page, non-numeric locator or a list we cannot split: keep it whole.
  return { start: value };
}

/** Full `issued` date as `YYYY/M/D`; a bare year stays a year. */
function risDate(item: ExportItem): string | undefined {
  const first = item.issued?.['date-parts']?.[0];
  if (first !== undefined && first.length > 0) return first.join('/');
  const year = yearOf(item);
  return year === undefined ? undefined : String(year);
}

function renderEntry(item: ExportItem): string {
  const type = RIS_TYPES[item.type] ?? 'GEN';
  const lines: string[] = [tag('TY', type), tag('ID', exportKey(item))];

  for (const name of item.author ?? []) {
    const value = risName(name);
    if (value !== undefined) lines.push(tag('AU', value));
  }

  const title = clean(item.title);
  if (title !== undefined) lines.push(tag('TI', title));

  const container = clean(item['container-title']);
  if (container !== undefined) lines.push(tag(type === 'JOUR' ? 'JO' : 'T2', container));

  const date = risDate(item);
  if (date !== undefined) lines.push(tag('PY', date));

  const volume = clean(item.volume);
  if (volume !== undefined) lines.push(tag('VL', volume));

  const issue = clean(item.issue);
  if (issue !== undefined) lines.push(tag('IS', issue));

  const pages = splitPageRange(item.page);
  if (pages !== undefined) {
    lines.push(tag('SP', pages.start));
    if (pages.end !== undefined) lines.push(tag('EP', pages.end));
  }

  const doi = clean(item.DOI);
  if (doi !== undefined) lines.push(tag('DO', bareDoi(doi)));

  const url = clean(item.URL);
  if (url !== undefined) lines.push(tag('UR', url));

  const publisher = clean(item.publisher);
  if (publisher !== undefined) lines.push(tag('PB', publisher));

  lines.push(tag('ER', ''));
  return lines.join('\n');
}

/**
 * Render every stored item as one RIS record. Pure and deterministic; empty
 * input yields an empty string. Values are emitted as UTF-8 without escaping,
 * and each record ends with the required `ER  - ` terminator.
 */
export function renderRIS(items: readonly ExportItem[]): string {
  if (items.length === 0) return '';
  return `${items.map(renderEntry).join('\n\n')}\n`;
}
