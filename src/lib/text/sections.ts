/**
 * Section detection v1: turn the text layer into a flat list of nested section
 * ranges in original `docText` offsets.
 *
 * The heuristic is deliberately conservative: only short, sentence-like-free
 * lines that stand out from the body in size or weight *and* carry a numbering
 * scheme or a known section keyword become headings. Anything else (paper
 * titles, author lines, figure captions) stays in the body text. When fewer
 * than two headings survive detection - slides, posters, scans with a thin
 * text layer - the result degrades to one section per page, titled `Page N`.
 *
 * Pure and synchronous: no I/O, no React. The boundary input is parsed with
 * zod so a malformed layout is an error rather than a silently corrupt outline.
 */

import { z } from 'zod';
import type { LayoutItem } from '../anchor/types';
import type { MappingSegment } from './normalize';
import { wordCount } from './sentences';

export type SectionKind = 'abstract' | 'heading' | 'references' | 'acknowledgments' | 'annex';

/**
 * What the heading says the section does, from the number-stripped title in
 * English or Finnish. `body` covers anything that does not name a role, and is
 * also what a subsections inherits when neither it nor its parent names one.
 * `back-matter` is references, acknowledgements, an appendix/annex or a table
 * of contents; a brief leaves those out.
 */
export type SectionRole =
  | 'abstract'
  | 'introduction'
  | 'method'
  | 'results'
  | 'discussion'
  | 'conclusion'
  | 'back-matter'
  | 'body';

export interface SectionNode {
  /** Deterministic: `s1`, `s2`, ... in section-start order. */
  id: string;
  kind: SectionKind;
  /** Derived from the heading title; inherited by subsections. */
  role: SectionRole;
  /** 1 for "1 Introduction" and "Abstract"; 2 for "2.1 Method". */
  level: number;
  /** Heading text with whitespace collapsed, numbering included. */
  title: string;
  /** Original `docText` offsets, end-exclusive. */
  charStart: number;
  charEnd: number;
  /** 1-based, inclusive. */
  pageStart: number;
  pageEnd: number;
  /** Parent section id; null at level 1 (and when no parent was found). */
  parent: string | null;
}

export interface DetectSectionsInput {
  items: LayoutItem[];
  docText: string;
  norm: string;
  segments: MappingSegment[];
}

export class SectionInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SectionInputError';
  }
}

/** Longest heading text accepted, in characters after whitespace collapse. */
const MAX_TITLE_CHARS = 120;
/** A heading has fewer words than this; longer lines read like prose. */
const MAX_TITLE_WORDS = 14;
/** A candidate must be at least this much larger than the body median. */
const SIZE_OUTLIER_RATIO = 1.06;
/** Below this bold share the body counts as regular, so bold can mark a heading. */
const BOLD_BODY_FRACTION = 0.5;
/** Items within this multiple of the font size share a line. */
const LINE_TOLERANCE = 0.5;
/** Items closer than this multiple of the font size join one heading run. */
const JOIN_GAP = 0.3;

/** `1`, `2.1`, `1.2.3` with an optional trailing dot. */
const DIGIT_NUMBERING = /^(\d+(?:\.\d+)*)\.?\s+\S/;
/** `IV`, `III.2` - roman numerals used as heading numbers. */
const ROMAN_NUMBERING = /^([IVXLCDM]+)((?:\.\d+)*)\.?\s+\S/;
/** `A. Title`, `A.1 Title` - lettered annex headings require the dot. */
const ANNEX_NUMBERING = /^([A-Z])\.(\d+(?:\.\d+)*)?\.?\s+\S/;
/** Leading numbering token, stripped before keyword tests. */
const LEADING_NUMBER = /^(?:\d+(?:\.\d+)*|[IVXLCDM]+|[A-Z](?:\.\d+)*)\.?\s+/;
/** `Appendix A`, `Annex B.2` - the keyword names the annex itself. */
const APPENDIX_KEYWORD = /^(?:appendix|annex)\s+[A-Z](?:\.(\d+(?:\.\d+)*))?/i;
/** A heading never ends with sentence punctuation. */
const TERMINAL_PUNCTUATION = /[.?!]$/;
/** Dot leaders and page numbers mark a table-of-contents line, not a heading. */
const DOT_LEADERS = /\.{2,}|(?:\.\s){2,}|…/;

/**
 * A line that is only a back-matter keyword is a heading even at body size and
 * weight; a table of contents line carries dot leaders or a page number and is
 * rejected by the exact match.
 */
const STRONG_BACK_MATTER =
  /^(?:references|bibliography|literature cited|lähteet|lähdeluettelo|viitteet|acknowledg(?:e)?ments?|kiitokset|appendix|appendices|annex|liite|liitteet|contents|table of contents|sisällys|sisällysluettelo)$/i;
/** `Liite 1`, `Liite 1: Kyselylomake`, `Appendix A` - labelled, not prose. */
const NUMBERED_ANNEX_HEADING =
  /^(?:appendix|appendices|annex|liite|liitteet)\s+(?:\d+|[A-Z])(?:\s*[:.][\s\S]*)?$/i;
/** The word that makes a heading an appendix for the after-appendix rule. */
const APPENDIX_TITLE = /^(?:appendix|appendices|annex|liite|liitteet)\b/i;

/** Back matter in either language; matching the title start is enough. */
const BACK_MATTER_TITLE =
  /^(?:references|bibliography|literature cited|lähteet|lähdeluettelo|viitteet|acknowledg(?:e)?ments?|kiitokset|appendix|appendices|annex|liite|liitteet|contents|table of contents|sisällys|sisällysluettelo)\b/i;
/** `(?!\w)` not `\b`: the word ends in `ä`, which `\b` does not treat as word. */
const ABSTRACT_TITLE = /^(?:abstract|tiivistelmä|abstrakti)(?!\w)/i;
const INTRODUCTION_TITLE =
  /^(?:introduction|background|related work|johdanto|johdatus|tausta|kirjallisuuskatsaus)\b/i;
/** Compounds count: "Materials and methods", "Aineisto ja menetelmät". */
const METHOD_TITLE = /(?:\b(?:methods?|methodology)\b|menetelm|aineisto)/i;
/** "Results and discussion" reads as results, so this comes before discussion. */
const RESULTS_TITLE = /^(?:results|evaluation|tulokset|tutkimustulokset)\b/i;
const DISCUSSION_TITLE = /^(?:discussion|pohdinta|keskustelu)\b/i;
const CONCLUSION_TITLE = /^(?:conclusions?|johtopäätökset|päätelmät|yhteenveto)\b/i;

/** Findings and argument a paper may carry after an appendix; not back matter. */
const AFTER_APPENDIX_ROLES: ReadonlySet<SectionRole> = new Set<SectionRole>([
  'method',
  'results',
  'discussion',
  'conclusion',
]);

const layoutItemSchema = z.object({
  page: z.number().int().positive(),
  x: z.number(),
  y: z.number(),
  w: z.number().nonnegative(),
  h: z.number().nonnegative(),
  str: z.string(),
  charStart: z.number().int().nonnegative(),
  charEnd: z.number().int().nonnegative(),
  fontSize: z.number().positive(),
  bold: z.boolean(),
});

const segmentSchema = z.object({
  normStart: z.number().int().nonnegative(),
  normEnd: z.number().int().nonnegative(),
  origStart: z.number().int().nonnegative(),
  origEnd: z.number().int().nonnegative(),
});

const inputSchema = z
  .object({
    items: z.array(layoutItemSchema),
    docText: z.string(),
    norm: z.string(),
    segments: z.array(segmentSchema),
  })
  .superRefine(({ items, docText, norm, segments }, ctx) => {
    let previousStart = -1;
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      if (item === undefined) continue;

      if (item.charStart > item.charEnd) {
        ctx.addIssue({
          code: 'custom',
          path: ['items', index, 'charStart'],
          message: 'charStart is after charEnd',
        });
      }
      if (item.charEnd > docText.length) {
        ctx.addIssue({
          code: 'custom',
          path: ['items', index, 'charEnd'],
          message: `charEnd ${item.charEnd} is past the end of docText (${docText.length})`,
        });
      }
      if (item.charStart < previousStart) {
        ctx.addIssue({
          code: 'custom',
          path: ['items', index, 'charStart'],
          message: 'items must be ordered by charStart',
        });
      }
      previousStart = item.charStart;
    }

    let previousNorm = -1;
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index];
      if (segment === undefined) continue;

      if (segment.normStart > segment.normEnd) {
        ctx.addIssue({
          code: 'custom',
          path: ['segments', index, 'normStart'],
          message: 'normStart is after normEnd',
        });
      }
      if (segment.origStart > segment.origEnd) {
        ctx.addIssue({
          code: 'custom',
          path: ['segments', index, 'origStart'],
          message: 'origStart is after origEnd',
        });
      }
      if (segment.normEnd > norm.length) {
        ctx.addIssue({
          code: 'custom',
          path: ['segments', index, 'normEnd'],
          message: `normEnd ${segment.normEnd} is past the end of norm (${norm.length})`,
        });
      }
      if (segment.origEnd > docText.length) {
        ctx.addIssue({
          code: 'custom',
          path: ['segments', index, 'origEnd'],
          message: `origEnd ${segment.origEnd} is past the end of docText (${docText.length})`,
        });
      }
      if (segment.normStart < previousNorm) {
        ctx.addIssue({
          code: 'custom',
          path: ['segments', index, 'normStart'],
          message: 'segments must be ordered by normStart',
        });
      }
      previousNorm = segment.normStart;
    }
  });

interface DetectedHeading {
  kind: SectionKind;
  role: SectionRole;
  level: number;
  title: string;
  /** First character of the heading text. */
  start: number;
  /** End of the heading text itself (not of its section). */
  textEnd: number;
  page: number;
}

interface SectionDraft {
  id: string;
  kind: SectionKind;
  role: SectionRole;
  level: number;
  title: string;
  charStart: number;
  charEnd: number;
  pageStart: number;
  pageEnd: number;
  parent: string | null;
}

function issueMessage(error: z.ZodError): string {
  const issue = error.issues[0];
  if (issue === undefined) return 'invalid section detection input';
  const path = issue.path.join('.');
  return path.length > 0 ? `${path}: ${issue.message}` : issue.message;
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function countDots(text: string): number {
  let dots = 0;
  for (const ch of text) if (ch === '.') dots += 1;
  return dots;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  if (sorted.length % 2 === 1) return sorted[middle] ?? 0;
  return ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

/** Heading text without its numbering token, for keyword matching. */
function stripNumbering(text: string): string {
  return text.replace(LEADING_NUMBER, '');
}

/** Numbering stripped, trailing separator dropped; the form role matching reads. */
function bareHeading(text: string): string {
  return stripNumbering(text).replace(/[:.]$/, '').trim();
}

/**
 * What a heading title calls its section. Matching is on the number-stripped
 * title in English or Finnish; `body` when nothing matches, which lets a
 * subsection inherit its parent's role. `back-matter` wins over the rest:
 * "References and further reading" is back matter, not an introduction.
 */
export function sectionRoleForTitle(title: string): SectionRole {
  const key = bareHeading(title);
  if (key.length === 0) return 'body';
  if (BACK_MATTER_TITLE.test(key)) return 'back-matter';
  if (ABSTRACT_TITLE.test(key)) return 'abstract';
  if (INTRODUCTION_TITLE.test(key)) return 'introduction';
  if (METHOD_TITLE.test(key)) return 'method';
  if (RESULTS_TITLE.test(key)) return 'results';
  if (DISCUSSION_TITLE.test(key)) return 'discussion';
  if (CONCLUSION_TITLE.test(key)) return 'conclusion';
  return 'body';
}

/**
 * True for a short line that names back matter on its own: a bare keyword such
 * as `Lähteet` or `Sisällys`, or a labelled appendix such as `Liite 2: ...`.
 * Such a line becomes a heading without the size or weight outlier gate; a
 * table-of-contents line (dot leaders, page number) and a prose sentence are
 * not accepted.
 */
function isStrongBackMatterHeading(text: string): boolean {
  const key = bareHeading(text);
  if (key.length === 0) return false;
  if (DOT_LEADERS.test(key) || DOT_LEADERS.test(text)) return false;
  return STRONG_BACK_MATTER.test(key) || NUMBERED_ANNEX_HEADING.test(key);
}

/** `Liite 1: ...`, `Appendix A`; the word the after-appendix rule keys on. */
function isAppendixTitle(title: string): boolean {
  return APPENDIX_TITLE.test(stripNumbering(title).trim());
}

function numberingLevel(text: string): number {
  const digits = DIGIT_NUMBERING.exec(text);
  if (digits !== null) return countDots(digits[1] ?? '') + 1;

  const roman = ROMAN_NUMBERING.exec(text);
  if (roman !== null) return countDots(roman[2] ?? '') + 1;

  const annex = ANNEX_NUMBERING.exec(text);
  if (annex !== null) {
    const sub = annex[2];
    return sub === undefined ? 1 : 2 + countDots(sub);
  }

  return 1;
}

interface HeadingShape {
  kind: SectionKind;
  level: number;
}

/**
 * Kind and level of a heading-shaped line, or null when the line carries no
 * numbering and no known section keyword. Such outliers are ignored on
 * purpose: a large bold paper title is not a section.
 */
function classifyHeading(text: string): HeadingShape | null {
  const bare = bareHeading(text);
  const level = numberingLevel(text);

  if (ABSTRACT_TITLE.test(bare)) return { kind: 'abstract', level };
  if (
    /^(?:references|bibliography|literature cited|lähteet|lähdeluettelo|viitteet)\b/i.test(bare)
  ) {
    return { kind: 'references', level };
  }
  if (/^(?:acknowledg(?:e)?ments?|kiitokset)$/i.test(bare)) {
    return { kind: 'acknowledgments', level };
  }
  if (/^(?:contents|table of contents|sisällys|sisällysluettelo)$/i.test(bare)) {
    return { kind: 'heading', level };
  }

  const appendix = APPENDIX_KEYWORD.exec(bare);
  if (appendix !== null) {
    const sub = appendix[1];
    return { kind: 'annex', level: sub === undefined ? 1 : 2 + countDots(sub) };
  }
  if (
    /^(?:appendix|appendices|annex|liite|liitteet)(?:\s+(?:\d+|[A-Z])(?:\s*[:.][\s\S]*)?)?$/i.test(
      bare,
    )
  ) {
    return { kind: 'annex', level };
  }

  if (DIGIT_NUMBERING.test(text) || ROMAN_NUMBERING.test(text)) {
    return { kind: 'heading', level };
  }
  if (ANNEX_NUMBERING.test(text)) return { kind: 'annex', level };

  return null;
}

/**
 * Slice the normalised text covering an original range, expanding to whole
 * segments so a ligature or expanded form is never split. Falls back to the
 * raw text when the segment map does not cover the range.
 */
function normalizedSlice(
  start: number,
  end: number,
  docText: string,
  norm: string,
  segments: MappingSegment[],
): string {
  const fallback = docText.slice(start, end);
  if (end <= start) return '';

  let low = 0;
  let high = segments.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    const segment = segments[middle];
    if (segment !== undefined && segment.origEnd <= start) low = middle + 1;
    else high = middle;
  }

  let firstNorm = Number.POSITIVE_INFINITY;
  let lastNorm = Number.NEGATIVE_INFINITY;
  for (let index = low; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment === undefined || segment.origStart >= end) break;
    if (segment.origEnd <= start) continue;
    if (segment.normStart < firstNorm) firstNorm = segment.normStart;
    if (segment.normEnd > lastNorm) lastNorm = segment.normEnd;
  }

  if (lastNorm <= firstNorm) return fallback;
  return norm.slice(firstNorm, lastNorm);
}

/** Items on one visual line: same page and within half a font size in y. */
function groupLines(items: LayoutItem[]): LayoutItem[][] {
  const lines: LayoutItem[][] = [];
  let current: LayoutItem[] = [];

  for (const item of items) {
    const previous = current[current.length - 1];
    const sameLine =
      previous !== undefined &&
      item.page === previous.page &&
      Math.abs(item.y - previous.y) <= LINE_TOLERANCE * Math.max(item.fontSize, previous.fontSize);
    if (sameLine) {
      current.push(item);
    } else {
      if (current.length > 0) lines.push(current);
      current = [item];
    }
  }
  if (current.length > 0) lines.push(current);

  return lines;
}

/** Split a line into runs whose items are horizontally adjacent. */
function splitRuns(line: LayoutItem[]): LayoutItem[][] {
  const runs: LayoutItem[][] = [];
  let current: LayoutItem[] = [];

  for (const item of line) {
    const previous = current[current.length - 1];
    if (previous === undefined) {
      current = [item];
      continue;
    }
    const gap = item.x - (previous.x + previous.w);
    if (gap < JOIN_GAP * Math.max(item.fontSize, previous.fontSize)) {
      current.push(item);
    } else {
      runs.push(current);
      current = [item];
    }
  }
  if (current.length > 0) runs.push(current);

  return runs;
}

function detectHeadings(
  items: LayoutItem[],
  docText: string,
  norm: string,
  segments: MappingSegment[],
): DetectedHeading[] {
  const sizes = items.map((item) => item.fontSize);
  const bodyMedian = median(sizes);
  const boldShare = items.filter((item) => item.bold).length / items.length;

  const headings: DetectedHeading[] = [];

  for (const line of groupLines(items)) {
    for (const run of splitRuns(line)) {
      const first = run[0];
      const last = run[run.length - 1];
      if (first === undefined || last === undefined) continue;

      const raw = normalizedSlice(first.charStart, last.charEnd, docText, norm, segments);
      const title = collapseWhitespace(raw);
      if (title.length === 0 || title.length >= MAX_TITLE_CHARS) continue;
      if (wordCount(title) >= MAX_TITLE_WORDS) continue;
      if (TERMINAL_PUNCTUATION.test(title)) continue;

      const fontSize = Math.max(...run.map((item) => item.fontSize));
      const bold = run.every((item) => item.bold);
      const sizeOutlier = fontSize > SIZE_OUTLIER_RATIO * bodyMedian;
      const boldOutlier = bold && boldShare < BOLD_BODY_FRACTION;
      // A bare back-matter keyword is a heading at body size too; without this
      // a `Lähteet` or `Liitteet` line would stay inside the last body section.
      const strongBackMatter = isStrongBackMatterHeading(title);
      if (!sizeOutlier && !boldOutlier && !strongBackMatter) continue;

      const shape = classifyHeading(title);
      if (shape === null) continue;

      const previous = headings[headings.length - 1];
      if (previous !== undefined && first.charStart <= previous.start) continue;

      headings.push({
        kind: shape.kind,
        role: sectionRoleForTitle(title),
        level: shape.level,
        title,
        start: first.charStart,
        textEnd: last.charEnd,
        page: first.page,
      });
    }
  }

  return headings;
}

function itemPageAt(items: LayoutItem[], offset: number): number {
  if (items.length === 0) return 1;

  let low = 0;
  let high = items.length - 1;
  let best = items[0]?.page ?? 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const item = items[middle];
    if (item === undefined) break;
    if (item.charStart <= offset) {
      best = item.page;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return best;
}

function trimEndOffset(docText: string, end: number): number {
  let cursor = end;
  while (cursor > 0 && /\s/.test(docText.charAt(cursor - 1))) cursor -= 1;
  return cursor;
}

function trimStartOffset(docText: string, start: number, end: number): number {
  let cursor = start;
  while (cursor < end && /\s/.test(docText.charAt(cursor))) cursor += 1;
  return cursor;
}

/** The first visual line of a page, joined across its runs. */
function pageFirstLine(items: LayoutItem[], page: number, docText: string): string {
  const pageItems = items.filter((item) => item.page === page);
  const first = pageItems[0];
  if (first === undefined) return '';

  const line: string[] = [];
  for (const item of pageItems) {
    if (Math.abs(item.y - first.y) > LINE_TOLERANCE * Math.max(item.fontSize, first.fontSize)) {
      break;
    }
    line.push(docText.slice(item.charStart, item.charEnd));
  }
  return collapseWhitespace(line.join(' '));
}

function pageSections(items: LayoutItem[], docText: string): SectionNode[] {
  const spans: { page: number; start: number; end: number }[] = [];

  for (const item of items) {
    const last = spans[spans.length - 1];
    if (last !== undefined && last.page === item.page) {
      last.start = Math.min(last.start, item.charStart);
      last.end = Math.max(last.end, item.charEnd);
    } else {
      spans.push({ page: item.page, start: item.charStart, end: item.charEnd });
    }
  }

  // Without a usable heading on a page, a back-matter keyword opening a page in
  // the second half still marks that page and everything after it as back
  // matter. The prompt filter ignores the roles if they would drop too much.
  const lastPage = spans[spans.length - 1]?.page ?? 1;
  let backMatterFrom: number | null = null;
  for (const span of spans) {
    if (span.page * 2 <= lastPage) continue;
    if (isStrongBackMatterHeading(pageFirstLine(items, span.page, docText))) {
      backMatterFrom = span.page;
      break;
    }
  }

  return spans.map((span, index) => {
    const charEnd = Math.max(span.start, trimEndOffset(docText, span.end));
    return {
      id: `s${index + 1}`,
      kind: 'heading' as const,
      role: backMatterFrom !== null && span.page >= backMatterFrom ? 'back-matter' : 'body',
      level: 1,
      title: `Page ${span.page}`,
      charStart: span.start,
      charEnd,
      pageStart: span.page,
      pageEnd: span.page,
      parent: null,
    };
  });
}

function frontMatter(
  items: LayoutItem[],
  docText: string,
  limit: number,
): Omit<SectionDraft, 'id' | 'parent'> | null {
  const charStart = trimStartOffset(docText, 0, limit);
  const charEnd = trimEndOffset(docText, limit);
  if (charEnd <= charStart) return null;

  return {
    kind: 'heading',
    role: 'body',
    level: 1,
    title: 'Front matter',
    charStart,
    charEnd,
    pageStart: itemPageAt(items, charStart),
    pageEnd: itemPageAt(items, charEnd - 1),
  };
}

function buildSections(
  headings: DetectedHeading[],
  items: LayoutItem[],
  docText: string,
): SectionNode[] {
  const first = headings[0];
  const drafts: Omit<SectionDraft, 'id' | 'parent'>[] = [];

  if (first !== undefined) {
    const front = frontMatter(items, docText, first.start);
    if (front !== null) drafts.push(front);
  }

  for (let index = 0; index < headings.length; index += 1) {
    const heading = headings[index];
    if (heading === undefined) continue;

    let charEnd = docText.length;
    for (let next = index + 1; next < headings.length; next += 1) {
      const candidate = headings[next];
      if (candidate !== undefined && candidate.level <= heading.level) {
        charEnd = candidate.start;
        break;
      }
    }
    charEnd = Math.max(heading.textEnd, trimEndOffset(docText, charEnd));

    drafts.push({
      kind: heading.kind,
      role: heading.role,
      level: heading.level,
      title: heading.title,
      charStart: heading.start,
      charEnd,
      pageStart: heading.page,
      pageEnd: Math.max(heading.page, itemPageAt(items, Math.max(heading.start, charEnd - 1))),
    });
  }

  const nodes: SectionNode[] = drafts.map((draft, index) => ({
    ...draft,
    id: `s${index + 1}`,
    parent: null,
  }));

  // Headings are ordered by start, so a stack of open sections resolves parents.
  const stack: SectionNode[] = [];
  for (const node of nodes) {
    while (stack.length > 0 && (stack[stack.length - 1]?.level ?? 0) >= node.level) {
      stack.pop();
    }
    node.parent = stack[stack.length - 1]?.id ?? null;
    stack.push(node);
  }

  assignRoles(nodes, docText);
  return nodes;
}

/**
 * Role inheritance and the after-appendix rule. Top-level roles are resolved
 * first so a "References" heading after an appendix in the second half cannot
 * become body text again; subsections then take their own role, else their
 * parent's. Nothing under back matter escapes it.
 */
function assignRoles(nodes: SectionNode[], docText: string): void {
  const byId = new Map(nodes.map((node) => [node.id, node] as const));
  const half = docText.length / 2;
  let afterAppendix = false;

  for (const node of nodes) {
    if (node.parent !== null) continue;

    const own = sectionRoleForTitle(node.title);
    if (afterAppendix && !AFTER_APPENDIX_ROLES.has(own)) {
      node.role = 'back-matter';
    } else {
      node.role = own;
    }

    if (
      sectionRoleForTitle(node.title) === 'back-matter' &&
      isAppendixTitle(node.title) &&
      node.charStart >= half
    ) {
      afterAppendix = true;
    }
  }

  for (const node of nodes) {
    if (node.parent === null) continue;
    const parent = byId.get(node.parent);
    if (parent?.role === 'back-matter') {
      node.role = 'back-matter';
      continue;
    }
    const own = sectionRoleForTitle(node.title);
    node.role = own === 'body' ? (parent?.role ?? 'body') : own;
  }
}

/**
 * Detect the document outline. Ranges are in original `docText` offsets,
 * ordered by start, non-overlapping among siblings; a child range nests inside
 * its parent. Fewer than two headings yields one section per page.
 */
export function detectSections(input: DetectSectionsInput): SectionNode[] {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) throw new SectionInputError(issueMessage(parsed.error));

  const { items, docText, norm, segments } = parsed.data;
  if (items.length === 0) return [];

  const headings = detectHeadings(items, docText, norm, segments);
  if (headings.length < 2) return pageSections(items, docText);

  return buildSections(headings, items, docText);
}

/** The fields a section shares with a brief prompt section for role filtering. */
export interface RoleBearingSection {
  role?: SectionRole | undefined;
  kind?: SectionKind | undefined;
  charStart: number;
  charEnd: number;
}

/**
 * References, acknowledgements, annexes and anything else the detector marked
 * back matter. Kept separate from the character guard so a caller can count
 * what a filter would drop.
 */
export function isBackMatterSection(section: Pick<RoleBearingSection, 'role' | 'kind'>): boolean {
  return (
    section.role === 'back-matter' ||
    section.kind === 'references' ||
    section.kind === 'acknowledgments' ||
    section.kind === 'annex'
  );
}

/**
 * The sections a brief may prompt: back matter is left out, abstract and front
 * matter stay in. A detector that would drop every section or more than 60% of
 * the characters is not trusted to know the outline, so nothing is dropped.
 */
export function withoutBackMatter<T extends RoleBearingSection>(sections: readonly T[]): T[] {
  const kept = sections.filter((section) => !isBackMatterSection(section));
  if (kept.length === 0) return [...sections];

  let total = 0;
  let keptChars = 0;
  for (const section of sections) total += Math.max(0, section.charEnd - section.charStart);
  for (const section of kept) keptChars += Math.max(0, section.charEnd - section.charStart);
  if (total > 0 && total - keptChars > total * 0.6) return [...sections];

  return kept;
}
