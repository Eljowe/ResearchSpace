/**
 * Minimal CSL-JSON type model: enough for reference export (APA, BibTeX).
 * We intentionally model only the fields this app can round-trip.
 */

export interface CslName {
  family?: string;
  given?: string;
  /** Organizational / literal name (no family/given split). */
  literal?: string;
  suffix?: string;
}

export interface CslDate {
  'date-parts'?: number[][];
  raw?: string;
  year?: number;
}

export type CslType =
  | 'article-journal'
  | 'book'
  | 'chapter'
  | 'paper-conference'
  | 'thesis'
  | 'report'
  | 'webpage'
  | 'manuscript'
  | 'other'
  | (string & {});

export interface CslItem {
  id?: string;
  type: CslType;
  title?: string;
  author?: CslName[];
  editor?: CslName[];
  issued?: CslDate;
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
