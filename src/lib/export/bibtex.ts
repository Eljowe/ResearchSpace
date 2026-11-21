import { citeKey, yearOf } from '../csl/citeKey';
import type { CslItem, CslName } from '../csl/types';

const BIBTEX_TYPES: Record<string, string> = {
  'article-journal': 'article',
  article: 'article',
  book: 'book',
  chapter: 'incollection',
  'paper-conference': 'inproceedings',
  thesis: 'phdthesis',
  report: 'techreport',
  webpage: 'misc',
  manuscript: 'unpublished',
};

function escapeBib(value: string): string {
  return value
    .replace(/\\/g, '\\textbackslash{}')
    .replace(/([&%$#_])/g, '\\$1')
    .replace(/\{/g, '\\{')
    .replace(/\}/g, '\\}');
}

function bibNames(names: readonly CslName[] | undefined): string | undefined {
  if (names === undefined || names.length === 0) return undefined;
  return names
    .map((name) => {
      if (name.literal !== undefined) return name.literal;
      const family = name.family ?? '';
      const given = name.given ?? '';
      return given.length > 0 ? `${family}, ${given}` : family;
    })
    .filter((name) => name.length > 0)
    .join(' and ');
}

/** CSL type mapping, field escaping, stable `firstAuthorYearFirstWord` keys. */
export function toBibTeX(item: CslItem): string {
  const kind = BIBTEX_TYPES[item.type] ?? 'misc';
  const fields: Array<[string, string]> = [];

  const author = bibNames(item.author);
  if (author !== undefined) fields.push(['author', escapeBib(author)]);

  const editor = bibNames(item.editor);
  if (editor !== undefined) fields.push(['editor', escapeBib(editor)]);

  if (item.title !== undefined) fields.push(['title', escapeBib(item.title)]);

  if (item['container-title'] !== undefined) {
    const key = item.type === 'article-journal' ? 'journal' : 'booktitle';
    fields.push([key, escapeBib(item['container-title'])]);
  }

  const year = yearOf(item);
  if (year !== undefined) fields.push(['year', String(year)]);
  if (item.volume !== undefined) fields.push(['volume', escapeBib(item.volume)]);
  if (item.issue !== undefined) fields.push(['number', escapeBib(item.issue)]);
  if (item.page !== undefined) {
    const range = item.page.replace(/(\d)\s*[-\u2013\u2014]\s*(\d)/g, '$1--$2');
    fields.push(['pages', escapeBib(range)]);
  }
  if (item.publisher !== undefined) fields.push(['publisher', escapeBib(item.publisher)]);
  if (item['publisher-place'] !== undefined) {
    fields.push(['address', escapeBib(item['publisher-place'])]);
  }
  if (item.DOI !== undefined) fields.push(['doi', escapeBib(item.DOI)]);
  if (item.URL !== undefined) fields.push(['url', escapeBib(item.URL)]);
  if (item.ISBN !== undefined) fields.push(['isbn', escapeBib(item.ISBN)]);
  if (item.ISSN !== undefined) fields.push(['issn', escapeBib(item.ISSN)]);

  const body = fields.map(([key, value]) => `  ${key} = {${value}},`).join('\n');
  return `@${kind}{${citeKey(item)},\n${body}\n}\n`;
}
