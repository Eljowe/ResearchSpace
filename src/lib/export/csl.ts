import type { CslDate, CslItem, CslName } from '../csl/types';

/**
 * The subset of CSL-JSON that citation-js accepts as `@csl/object` input.
 * CSL-JSON is citation-js's native shape, so this is mostly normalisation:
 * drop empty strings, split names, collapse dates, and send a bare DOI.
 */
export interface CitationJsName {
  family?: string;
  given?: string;
  literal?: string;
  suffix?: string;
}

export interface CitationJsDate {
  'date-parts'?: number[][];
  raw?: string;
}

export interface CitationJsItem {
  id?: string;
  type: string;
  title?: string;
  author?: CitationJsName[];
  editor?: CitationJsName[];
  issued?: CitationJsDate;
  'container-title'?: string;
  volume?: string;
  issue?: string;
  page?: string;
  publisher?: string;
  'publisher-place'?: string;
  DOI?: string;
  URL?: string;
  ISBN?: string;
  ISSN?: string;
}

const TYPE_ALIASES: Record<string, string> = {
  other: 'document',
};

const DOI_URL_PREFIX = /^https?:\/\/(?:dx\.)?doi\.org\//i;

function cleanString(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function normalizeType(type: string): string {
  const trimmed = cleanString(type) ?? 'document';
  return TYPE_ALIASES[trimmed] ?? trimmed;
}

function toName(name: CslName): CitationJsName | undefined {
  const literal = cleanString(name.literal);
  if (literal !== undefined) return { literal };

  const family = cleanString(name.family);
  const given = cleanString(name.given);
  const suffix = cleanString(name.suffix);
  if (family === undefined && given === undefined) return undefined;

  const output: CitationJsName = {};
  if (family !== undefined) output.family = family;
  if (given !== undefined) output.given = given;
  if (suffix !== undefined) output.suffix = suffix;
  return output;
}

function toNames(names: CslName[] | undefined): CitationJsName[] | undefined {
  if (names === undefined) return undefined;
  const output = names.map(toName).filter((name) => name !== undefined);
  return output.length === 0 ? undefined : output;
}

function toDate(date: CslDate | undefined): CitationJsDate | undefined {
  if (date === undefined) return undefined;

  const parts = date['date-parts']
    ?.map((part) => part.filter((value) => Number.isFinite(value)))
    .filter((part) => part.length > 0);
  if (parts !== undefined && parts.length > 0) return { 'date-parts': parts };

  if (typeof date.year === 'number' && Number.isFinite(date.year)) {
    return { 'date-parts': [[date.year]] };
  }

  const raw = cleanString(date.raw);
  return raw === undefined ? undefined : { raw };
}

function bareDoi(value: string | undefined): string | undefined {
  const doi = cleanString(value)?.replace(DOI_URL_PREFIX, '').trim();
  return doi === undefined || doi.length === 0 ? undefined : doi;
}

/** Convert one stored CSL item into citation-js's native CSL-JSON input. */
export function toCitationJsInput(item: CslItem): CitationJsItem {
  const output: CitationJsItem = { type: normalizeType(item.type) };

  const id = cleanString(item.id);
  if (id !== undefined) output.id = id;

  const title = cleanString(item.title);
  if (title !== undefined) output.title = title;

  const author = toNames(item.author);
  if (author !== undefined) output.author = author;

  const editor = toNames(item.editor);
  if (editor !== undefined) output.editor = editor;

  const issued = toDate(item.issued);
  if (issued !== undefined) output.issued = issued;

  const containerTitle = cleanString(item['container-title']);
  if (containerTitle !== undefined) output['container-title'] = containerTitle;

  const volume = cleanString(item.volume);
  if (volume !== undefined) output.volume = volume;

  const issue = cleanString(item.issue);
  if (issue !== undefined) output.issue = issue;

  const page = cleanString(item.page);
  if (page !== undefined) output.page = page;

  const publisher = cleanString(item.publisher);
  if (publisher !== undefined) output.publisher = publisher;

  const publisherPlace = cleanString(item['publisher-place']);
  if (publisherPlace !== undefined) output['publisher-place'] = publisherPlace;

  const doi = bareDoi(item.DOI);
  if (doi !== undefined) output.DOI = doi;

  const url = cleanString(item.URL);
  if (url !== undefined) output.URL = url;

  const isbn = cleanString(item.ISBN);
  if (isbn !== undefined) output.ISBN = isbn;

  const issn = cleanString(item.ISSN);
  if (issn !== undefined) output.ISSN = issn;

  return output;
}
