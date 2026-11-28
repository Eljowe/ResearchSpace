import { yearOf } from '../csl/citeKey';
import type { CslItem, CslName } from '../csl/types';

/**
 * A stored CSL item plus the source's `cite_key`. The key travels beside CSL
 * as `citation-key` so that `id` keeps its internal-source meaning
 * (`docs/EXPORT.md` section 1). The field is optional for callers that only
 * have a bare `CslItem`; `exportKey` then falls back to `id`.
 */
export interface ExportItem extends CslItem {
  'citation-key'?: string;
}

const BIBTEX_TYPES: Record<string, string> = {
  'article-journal': 'article',
  'paper-conference': 'inproceedings',
  'proceedings-article': 'inproceedings',
  chapter: 'incollection',
  book: 'book',
  report: 'techreport',
  techreport: 'techreport',
  thesis: 'phdthesis',
  webpage: 'misc',
  manuscript: 'unpublished',
  preprint: 'misc',
  article: 'misc',
};

/** Which container field a type uses, if any. */
const CONTAINER_FIELDS: Record<string, 'journal' | 'booktitle'> = {
  'article-journal': 'journal',
  'paper-conference': 'booktitle',
  'proceedings-article': 'booktitle',
  chapter: 'booktitle',
};

const LATEX_ESCAPES: Record<string, string> = {
  '\\': '\\textbackslash{}',
  '&': '\\&',
  '%': '\\%',
  $: '\\$',
  '#': '\\#',
  _: '\\_',
  '{': '\\{',
  '}': '\\}',
};

const DOI_URL_PREFIX = /^https?:\/\/(?:dx\.)?doi\.org\//i;

/** An arXiv container, but not bioRxiv or other lookalikes. */
const ARXIV_CONTAINER = /^arxiv(?:[\s.:]|$)/i;
const ARXIV_URL_ID = /arxiv\.org\/(?:abs|pdf)\/([^/?#\s]+)/i;
const ARXIV_DOI_ID = /^10\.48550\/arxiv\.(.+)$/i;

/** Line breaks and control characters would end an RIS line or split a BibTeX field. */
const CONTROL_RUN = /[\u0000-\u001F\u007F-\u009F\u2028\u2029]+/g;

/** Collapse line breaks and control characters to one space, then trim. */
export function singleLine(value: string): string {
  return value.replace(CONTROL_RUN, ' ').replace(/\s+/g, ' ').trim();
}

function clean(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = singleLine(value);
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Minimal LaTeX escaping. Accented letters are deliberately left as UTF-8:
 * all supported BibTeX tooling is UTF-8 capable, and passthrough keeps a
 * citation-js round trip byte-for-byte instead of risking a mangled `\'e`.
 */
function escapeLatex(value: string): string {
  return value.replace(/[\\&%$#_{}]/g, (char) => LATEX_ESCAPES[char] ?? char);
}

/** Identifiers are used verbatim so `_` and `%` survive the round trip. */
function verbatim(value: string): string {
  return value;
}

/** The stored cite key, never a regenerated `citeKey(item)`. */
export function exportKey(item: ExportItem): string {
  const key = clean(item['citation-key']);
  if (key !== undefined) return key;
  return clean(item.id) ?? 'untitled';
}

function formatName(name: CslName): string {
  const literal = clean(name.literal);
  if (literal !== undefined) return literal;

  const family = clean(name.family) ?? '';
  const given = clean(name.given) ?? '';
  if (family.length === 0) return given;
  return given.length > 0 ? `${family}, ${given}` : family;
}

function bibNames(names: readonly CslName[] | undefined): string | undefined {
  const formatted = (names ?? []).map(formatName).filter((name) => name.length > 0);
  return formatted.length === 0 ? undefined : formatted.join(' and ');
}

/** `123-145` / `123--145` / `123–145` -> `123--145`; anything else stays. */
function bibPages(page: string): string {
  const value = page.trim();
  const range = /^(\S+?)\s*[-\u2013\u2014]+\s*(\S+)$/.exec(value);
  if (range === null) return value;
  return `${range[1] ?? ''}--${range[2] ?? ''}`;
}

function bareDoi(value: string): string {
  return value.replace(DOI_URL_PREFIX, '').trim();
}

function arxivId(item: ExportItem): string | undefined {
  const url = clean(item.URL);
  const fromUrl = url === undefined ? undefined : ARXIV_URL_ID.exec(url)?.[1];
  if (fromUrl !== undefined) return fromUrl.replace(/\.pdf$/i, '').replace(/v\d+$/i, '');

  const doi = bareDoi(clean(item.DOI) ?? '');
  const fromDoi = ARXIV_DOI_ID.exec(doi)?.[1];
  return fromDoi?.replace(/v\d+$/i, '');
}

/** `article`/`preprint` in an arXiv container becomes `@misc` plus a note. */
function arxivNote(item: ExportItem): string | undefined {
  if (item.type !== 'article' && item.type !== 'preprint') return undefined;
  const container = clean(item['container-title']);
  if (container === undefined || !ARXIV_CONTAINER.test(container)) return undefined;

  const id = arxivId(item);
  return id === undefined ? 'arXiv preprint' : `arXiv preprint arXiv:${id}`;
}

function renderEntry(item: ExportItem): string {
  const fields: Array<[string, string]> = [];

  const author = bibNames(item.author);
  if (author !== undefined) fields.push(['author', escapeLatex(author)]);

  const editor = bibNames(item.editor);
  if (editor !== undefined) fields.push(['editor', escapeLatex(editor)]);

  const title = clean(item.title);
  if (title !== undefined) {
    // Double braces protect the title's capitalisation from BibTeX styles.
    fields.push(['title', `{${escapeLatex(title)}}`]);
  }

  const container = clean(item['container-title']);
  const containerField = CONTAINER_FIELDS[item.type];
  if (container !== undefined && containerField !== undefined) {
    fields.push([containerField, escapeLatex(container)]);
  }

  const year = yearOf(item);
  if (year !== undefined) fields.push(['year', String(year)]);

  const volume = clean(item.volume);
  if (volume !== undefined) fields.push(['volume', escapeLatex(volume)]);

  const issue = clean(item.issue);
  if (issue !== undefined) fields.push(['number', escapeLatex(issue)]);

  const page = clean(item.page);
  if (page !== undefined) fields.push(['pages', escapeLatex(bibPages(page))]);

  const publisher = clean(item.publisher);
  if (publisher !== undefined) fields.push(['publisher', escapeLatex(publisher)]);

  const address = clean(item['publisher-place']);
  if (address !== undefined) fields.push(['address', escapeLatex(address)]);

  const doi = clean(item.DOI);
  if (doi !== undefined) fields.push(['doi', verbatim(bareDoi(doi))]);

  const url = clean(item.URL);
  if (url !== undefined) fields.push(['url', verbatim(url)]);

  const isbn = clean(item.ISBN);
  if (isbn !== undefined) fields.push(['isbn', verbatim(isbn)]);

  const issn = clean(item.ISSN);
  if (issn !== undefined) fields.push(['issn', verbatim(issn)]);

  const note = arxivNote(item);
  if (note !== undefined) fields.push(['note', escapeLatex(note)]);

  const kind = BIBTEX_TYPES[item.type] ?? 'misc';
  const header = `@${kind}{${exportKey(item)}`;
  if (fields.length === 0) return `${header}}`;

  const body = fields.map(([name, value]) => `  ${name} = {${value}},`).join('\n');
  return `${header},\n${body}\n}`;
}

/**
 * Render every stored item as one BibTeX entry in a single `.bib` document.
 * Pure and deterministic; empty input yields an empty string. Entries are
 * separated by a blank line and keys come from `citation-key`, so an export
 * matches the keys used by notes.
 */
export function renderBibTeX(items: readonly ExportItem[]): string {
  if (items.length === 0) return '';
  return `${items.map(renderEntry).join('\n\n')}\n`;
}
