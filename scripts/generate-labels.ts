/**
 * generate-labels.ts — build the frozen anchor label files for the fixture corpus.
 *
 *   npm run generate-labels          # node scripts/generate-labels.ts
 *
 * Requires Node 23.6+ (type stripping) and the fetched corpus in
 * `tests/fixtures/pdfs/` (`npm run fixtures:fetch`). For every manifest paper
 * E01-E13 it extracts the PDF with the app's own extractor, assembles `docText`
 * and writes `tests/fixtures/labels/<id>.json` per
 * `tests/fixtures/labels/schema.json`:
 *
 *   ~10 `found`    verbatim body sentences from distinct pages
 *   ~3  `fuzzy`    the same sentences with exactly one interior word dropped,
 *                  recorded against the original sentence's range
 *   ~2  `not-found` sentences from another paper with three words replaced
 *
 * Every offset is read out of the extraction, never typed; see the labels
 * README. Before a label is written, the resolver is run on it and must report
 * what `expect` claims: an exact match on the recorded range, a fuzzy match
 * overlapping it, or no match at all. A candidate that fails is dropped, so the
 * committed set contains only quotes whose range is known to be right.
 *
 * Determinism: the same PDFs, pdf.js build and manifest produce byte-identical
 * label files. Selection runs on a seeded PRNG (seed = SEED_BASE + paper
 * number, written into the file as the generator's minor version), ties are
 * total orders, there is no timestamp, and `frozenAt` is left to the review
 * pass. A second run reports `unchanged` for every paper.
 *
 * Side effect: `pages` in `tests/fixtures/manifest.json` is filled from this
 * single extraction pass; every other manifest byte is preserved.
 *
 * Notes on the label kinds, because they are easy to get wrong:
 * - Quotes are capped at 25 whitespace words because `resolveQuote` rejects
 *   longer ones; a longer label would measure the cap, not the resolver.
 * - Curly quotes and en-dashes normalise to `' "` and `-`, so swapping them
 *   resolves *exactly* and cannot carry `expect: "fuzzy"`. Fuzzy labels are
 *   therefore single interior-word drops, and the resolver check enforces it.
 * - `page` on a `not-found` label is the donor sentence's page in its own
 *   paper; the eval passes it as a hint, which must never cause acceptance.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { LayoutItem, PageLayout } from '../src/lib/anchor/types.ts';
import type { DocIndex } from '../src/lib/anchor/types.ts';
import type { ExtractionResult } from '../src/services/pdf/schema.ts';
import { validateAgainstSchema } from './lib/json-schema.ts';
import { registerTsResolveHook } from './lib/ts-hook.ts';

registerTsResolveHook();

const FIXTURE_DIR = join('tests', 'fixtures');
const PDF_DIR = join(FIXTURE_DIR, 'pdfs');
const LABEL_DIR = join(FIXTURE_DIR, 'labels');
const MANIFEST_PATH = join(FIXTURE_DIR, 'manifest.json');
const SCHEMA_PATH = join(LABEL_DIR, 'schema.json');
const PDFJS_PACKAGE_PATH = join('node_modules', 'pdfjs-dist', 'package.json');

/** Bumped when the selection rules change; the seed is the minor part. */
const GENERATOR_PATH = 'scripts/generate-labels.ts';
const GENERATOR_MAJOR = 1;
/** Fixed, so a rerun reproduces the same labels on any day. */
const SEED_BASE = 20261121;

const FOUND_TARGET = 10;
const FUZZY_TARGET = 3;
const NOT_FOUND_TARGET = 2;

/** `resolveQuote` caps a quote at 300 chars / 35 words; labels stay under it. */
const MAX_QUOTE_CHARS = 300;
const MAX_QUOTE_WORDS = 35;
const MIN_SENTENCE_WORDS = 8;
const MIN_SENTENCE_CHARS = 60;
/** Fuzzy mutation cost budget: one dropped word well under the 10% edit line. */
const MAX_DROPPED_SHARE = 0.045;
/** A negative example must sit this far under the 0.90 acceptance line. */
const MAX_NEGATIVE_SIMILARITY = 0.88;
const NEGATIVE_WORDS_CHANGED = 3;

/** Page bands excluded as header/footer, as a fraction of page height. */
const BODY_TOP = 0.06;
const BODY_BOTTOM = 0.945;
const BODY_MIN_FONT_SHARE = 0.98;

const REPLACEMENT_WORDS = [
  'analysis',
  'apparatus',
  'baseline',
  'component',
  'constraint',
  'mechanism',
  'observations',
  'parameter',
  'procedure',
  'protocol',
  'sampling',
  'structure',
  'technique',
  'trajectory',
  'treatment',
  'variance',
];

const ABBREVIATIONS = new Set([
  'al',
  'approx',
  'ca',
  'cf',
  'dr',
  'e.g',
  'ed',
  'eds',
  'eq',
  'eqs',
  'et',
  'fig',
  'figs',
  'i.e',
  'inc',
  'jr',
  'ltd',
  'no',
  'nos',
  'p',
  'pp',
  'ref',
  'refs',
  'resp',
  'sec',
  'secs',
  'st',
  'univ',
  'vol',
  'vs',
]);

interface ManifestEntry extends Record<string, unknown> {
  id: string;
}

interface PageRange {
  page: number;
  charStart: number;
  charEnd: number;
}

interface Paper {
  id: string;
  pages: number;
  docText: string;
  items: LayoutItem[];
  pageRanges: PageRange[];
  pageLayouts: PageLayout[];
  candidates: Candidate[];
}

interface Candidate {
  text: string;
  start: number;
  end: number;
  page: number;
  words: number;
}

interface LabelClaim {
  id: string;
  quote: string;
  page: number;
  charStart?: number;
  charEnd?: number;
  expect: 'found' | 'fuzzy' | 'not-found';
  labeler: string;
  checked: boolean;
  note?: string;
}

interface LabelFile {
  paperId: string;
  extractor: string;
  generator: string;
  claims: LabelClaim[];
}

/** mulberry32: small, fast, and fully determined by its seed. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffled<T>(values: readonly T[], rng: () => number): T[] {
  const out = values.slice();
  for (let index = out.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(rng() * (index + 1));
    const a = out[index];
    const b = out[swap];
    if (a === undefined || b === undefined) continue;
    out[index] = b;
    out[swap] = a;
  }
  return out;
}

function wordCount(text: string): number {
  return text.split(/\s+/u).filter((word) => word.length > 0).length;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[(sorted.length - 1) >> 1] ?? 0;
}

const TERMINATORS = new Set(['.', '!', '?']);
const CLOSERS = new Set(['"', "'", ')', ']', '\u2019', '\u201D']);

function startsSentence(ch: string): boolean {
  return /[A-Z0-9("\u201C\u2018[]/u.test(ch);
}

/** True when the `.` at `dot` closes a known abbreviation or an initial. */
function isAbbreviation(text: string, dot: number): boolean {
  let start = dot;
  while (start > 0 && /[A-Za-z.]/u.test(text.charAt(start - 1))) start -= 1;
  const token = text.slice(start, dot).toLowerCase();
  if (token.length === 1 && /[a-z]/u.test(token)) return true;
  return ABBREVIATIONS.has(token);
}

/** Sentence spans of `text`, keeping offsets into `text`. Not a full NLP splitter. */
function sentenceSpans(text: string): { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = [];
  let start = 0;
  while (start < text.length && /\s/u.test(text.charAt(start))) start += 1;
  let index = start;

  while (index < text.length) {
    const ch = text.charAt(index);
    if (!TERMINATORS.has(ch)) {
      index += 1;
      continue;
    }

    let end = index + 1;
    while (end < text.length && CLOSERS.has(text.charAt(end))) end += 1;

    let next = end;
    while (next < text.length && /\s/u.test(text.charAt(next))) next += 1;

    const boundary =
      next >= text.length
        ? true
        : startsSentence(text.charAt(next)) && !isAbbreviation(text, index);

    if (boundary) {
      if (end > start) spans.push({ start, end });
      start = next;
      index = next;
    } else {
      index = end;
    }
  }

  if (start < text.length) spans.push({ start, end: text.length });
  return spans;
}

/** Body prose only: printable ASCII, no broken hyphen, no figure captions. */
function isBodyQuote(text: string): boolean {
  if (text.length < MIN_SENTENCE_CHARS || text.length > MAX_QUOTE_CHARS) return false;
  if (!/^[\x20-\x7E\n]+$/u.test(text)) return false;
  if (text.includes('-\n')) return false;
  if (/ {2,}/u.test(text)) return false;
  if (!/^[A-Z("]/u.test(text)) return false;
  if (!/[.!?]["')\]]?$/u.test(text)) return false;
  if (/(?:doi:|arxiv|https?:|www\.|@)/iu.test(text)) return false;
  if (/^(?:figure|fig\.|table|references|abstract)\b/iu.test(text)) return false;

  // A sentence that spans typeset lines can drag in equation rows and table
  // cells the item-level geometry calls body text: "( ", "n", "Q", "1430".
  // Require every line to carry real words, and the quote to be mostly letters.
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.length === 0) continue;
    if (line.length <= 2) return false;
    if (!/[A-Za-z]/u.test(line)) return false;
    if ((line.match(/[A-Za-z]{2,}/gu) ?? []).length === 0) return false;
  }
  if (/(?:^|\n)[ \t]+(?:\n|$)/u.test(text)) return false;
  const visible = text.replace(/\s+/gu, '');
  const letters = (text.match(/[A-Za-z]/gu) ?? []).length;
  if (visible.length === 0 || letters / visible.length < 0.6) return false;

  const words = text.split(/\s+/u).filter((word) => word.length > 0);
  if (words.length < MIN_SENTENCE_WORDS || words.length > MAX_QUOTE_WORDS) return false;
  const lowerWords = words.filter((word) => /^[a-z]{2,}$/u.test(word)).length;
  return lowerWords >= 4;
}

/**
 * Per-page font-size median and a page-height band decide which items are body
 * text; headers, footers, margin line numbers and figure labels fall outside.
 */
function bodyItemIds(
  items: readonly LayoutItem[],
  layouts: readonly PageLayout[],
): Set<LayoutItem> {
  const layoutByPage = new Map(layouts.map((layout) => [layout.page, layout]));
  const itemsByPage = new Map<number, LayoutItem[]>();
  for (const item of items) {
    const list = itemsByPage.get(item.page);
    if (list === undefined) itemsByPage.set(item.page, [item]);
    else list.push(item);
  }

  const body = new Set<LayoutItem>();
  for (const [page, pageItems] of itemsByPage) {
    const layout = layoutByPage.get(page);
    if (layout === undefined) continue;
    const sizes = pageItems
      .filter((item) => item.str.trim().length >= 8)
      .map((item) => item.fontSize);
    const medianSize = median(sizes);
    for (const item of pageItems) {
      const inBand =
        item.y >= layout.height * BODY_TOP && item.y + item.h <= layout.height * BODY_BOTTOM;
      const isBodySize =
        medianSize === 0 ? true : item.fontSize >= medianSize * BODY_MIN_FONT_SHARE;
      if (inBand && isBodySize) body.add(item);
    }
  }
  return body;
}

/**
 * Body sentences for one paper: maximal runs of consecutive body items on one
 * page, split into sentences, filtered to quotable prose. Offsets are absolute
 * in `docText` and every candidate is checked against it.
 */
function bodyCandidates(result: ExtractionResult): Candidate[] {
  const { docText, layout } = result;
  const { items, pages: layouts } = layout;
  const body = bodyItemIds(items, layouts);
  const candidates: Candidate[] = [];

  let runStart = -1;
  let runEnd = -1;
  let runPage = 0;

  const flush = (): void => {
    if (runStart < 0 || runEnd <= runStart) return;
    const text = docText.slice(runStart, runEnd);
    if (text.length < MIN_SENTENCE_CHARS) return;
    for (const span of sentenceSpans(text)) {
      const start = runStart + span.start;
      const end = runStart + span.end;
      const quote = docText.slice(start, end);
      if (!isBodyQuote(quote)) continue;
      candidates.push({ text: quote, start, end, page: runPage, words: wordCount(quote) });
    }
  };

  for (const item of items) {
    const isBody = body.has(item) && item.charEnd > item.charStart;
    const continues = isBody && runStart >= 0 && item.page === runPage;
    if (!continues) {
      flush();
      runStart = isBody ? item.charStart : -1;
      runEnd = isBody ? item.charEnd : -1;
      runPage = item.page;
      continue;
    }
    runEnd = item.charEnd;
  }
  flush();

  return candidates;
}

/** Group candidates by page, longest first, earliest first on a tie. */
function poolByPage(candidates: readonly Candidate[]): Map<number, Candidate[]> {
  const pools = new Map<number, Candidate[]>();
  for (const candidate of candidates) {
    const list = pools.get(candidate.page);
    if (list === undefined) pools.set(candidate.page, [candidate]);
    else list.push(candidate);
  }
  for (const list of pools.values()) {
    list.sort((a, b) => b.words - a.words || a.start - b.start);
  }
  return pools;
}

type ExactVerdict = 'ok' | 'ambiguous' | 'miss';

function verifyExact(doc: DocIndex, candidate: Candidate): ExactVerdict {
  const match = resolveQuote(doc, candidate.text, { pageHint: candidate.page });
  if (match === null) return 'miss';
  if (match.method !== 'exact') return 'ambiguous';
  if (match.charStart !== candidate.start || match.charEnd !== candidate.end) return 'ambiguous';
  return 'ok';
}

/** Ranges overlap half-open, which is what the eval's match rule uses. */
function overlaps(start: number, end: number, candidate: Candidate): boolean {
  return start < candidate.end && candidate.start < end;
}

/**
 * Pick up to `target` found labels, spread over pages: one per page in the
 * first round (richest page first), then a second pass before repeating a page.
 */
function chooseFound(
  paper: Paper,
  doc: DocIndex,
  rng: () => number,
): { chosen: Candidate[]; rejected: number } {
  const pools = poolByPage(paper.candidates);
  const pages = [...pools.keys()].sort((a, b) => {
    const bestA = pools.get(a)?.[0]?.words ?? 0;
    const bestB = pools.get(b)?.[0]?.words ?? 0;
    return bestB - bestA || a - b;
  });
  const jitter = new Map(pages.map((page) => [page, rng()]));
  pages.sort((a, b) => {
    const bestA = pools.get(a)?.[0]?.words ?? 0;
    const bestB = pools.get(b)?.[0]?.words ?? 0;
    if (bestA !== bestB) return bestB - bestA;
    return (jitter.get(a) ?? 0) - (jitter.get(b) ?? 0);
  });

  const chosen: Candidate[] = [];
  const taken = new Set<number>();
  const cursors = new Map(pages.map((page) => [page, 0]));
  let rejected = 0;
  let progress = true;

  while (chosen.length < FOUND_TARGET && progress) {
    progress = false;
    for (const page of pages) {
      if (chosen.length >= FOUND_TARGET) break;
      const pool = pools.get(page) ?? [];
      let cursor = cursors.get(page) ?? 0;
      while (cursor < pool.length) {
        const candidate = pool[cursor];
        cursor += 1;
        if (candidate === undefined || taken.has(candidate.start)) continue;
        if (verifyExact(doc, candidate) === 'ok') {
          taken.add(candidate.start);
          chosen.push(candidate);
          progress = true;
          break;
        }
        rejected += 1;
      }
      cursors.set(page, cursor);
    }
  }

  return { chosen, rejected };
}

interface Token {
  text: string;
  start: number;
  end: number;
}

function wordTokens(text: string): Token[] {
  return [...text.matchAll(/\S+/gu)].map((match) => ({
    text: match[0],
    start: match.index,
    end: match.index + match[0].length,
  }));
}

/**
 * Drop one interior word and verify the resolver still finds the sentence
 * fuzzily, overlapping the original range. Returns the mutated quote or null.
 */
function mutateDropWord(
  doc: DocIndex,
  candidate: Candidate,
): { quote: string; note: string } | null {
  const tokens = wordTokens(candidate.text);
  if (tokens.length < MIN_SENTENCE_WORDS + 1) return null;

  const interior = tokens
    .map((token, index) => ({ token, index }))
    .filter(({ index }) => index >= 1 && index <= tokens.length - 2)
    .sort((a, b) => a.token.text.length - b.token.text.length || a.index - b.index);

  for (const { token, index } of interior) {
    const next = tokens[index + 1];
    if (next === undefined) continue;
    const removal = next.start - token.start;
    const quote = candidate.text.slice(0, token.start) + candidate.text.slice(next.start);
    if (wordCount(quote) > MAX_QUOTE_WORDS) continue;
    if (removal / quote.length > MAX_DROPPED_SHARE) continue;

    const match = resolveQuote(doc, quote, { pageHint: candidate.page });
    if (match === null || match.method !== 'fuzzy') continue;
    if (!overlaps(match.charStart, match.charEnd, candidate)) continue;
    return { quote, note: `Fuzzy example: interior word "${token.text}" dropped.` };
  }
  return null;
}

/** Fuzzy labels come from sentences not already used as found ones. */
function chooseFuzzy(
  paper: Paper,
  doc: DocIndex,
  rng: () => number,
  usedStarts: ReadonlySet<number>,
): { claims: { candidate: Candidate; quote: string; note: string }[]; rejected: number } {
  const orderedAll = shuffled(paper.candidates, rng).sort(
    (a, b) => b.words - a.words || a.start - b.start,
  );
  const ordered = orderedAll.filter((candidate) => !usedStarts.has(candidate.start));

  const claims: { candidate: Candidate; quote: string; note: string }[] = [];
  const pages = new Set<number>();
  const taken = new Set<number>();
  let rejected = 0;

  const attempt = (candidate: Candidate, reuseNote = false): void => {
    const mutation = mutateDropWord(doc, candidate);
    if (mutation === null) {
      rejected += 1;
      return;
    }
    taken.add(candidate.start);
    pages.add(candidate.page);
    const note = reuseNote
      ? `${mutation.note} Reuses a sentence already labelled found.`
      : mutation.note;
    claims.push({ candidate, quote: mutation.quote, note });
  };

  // One label per page first, so the mutation is not crowded onto one spread.
  for (const candidate of ordered) {
    if (claims.length >= FUZZY_TARGET) break;
    if (pages.has(candidate.page)) continue;
    attempt(candidate);
  }
  // Then repeat a page rather than fall short of the target.
  for (const candidate of ordered) {
    if (claims.length >= FUZZY_TARGET) break;
    if (taken.has(candidate.start)) continue;
    attempt(candidate);
  }
  // A short paper (E13's line-numbered layout has few usable sentences) may
  // reuse a sentence already labelled `found`, as a different mutated quote.
  for (const candidate of orderedAll) {
    if (claims.length >= FUZZY_TARGET) break;
    if (taken.has(candidate.start)) continue;
    attempt(candidate, true);
  }

  return { claims, rejected };
}

interface DonorSentence {
  paperId: string;
  text: string;
  page: number;
}

/** Replace three interior words; the result must stay far below 0.90 similarity. */
function mutateReplaceWords(
  donor: DonorSentence,
  rng: () => number,
): { quote: string; note: string } | null {
  const tokens = wordTokens(donor.text);
  if (tokens.length < MIN_SENTENCE_WORDS + NEGATIVE_WORDS_CHANGED) return null;

  const eligible = tokens
    .map((token, index) => ({ token, index }))
    .filter(({ index }) => index >= 1 && index <= tokens.length - 2);
  if (eligible.length < NEGATIVE_WORDS_CHANGED) return null;

  const picks = shuffled(eligible, rng).slice(0, NEGATIVE_WORDS_CHANGED);
  picks.sort((a, b) => a.index - b.index);

  let quote = '';
  let cursor = 0;
  let lowerBoundEdits = 0;
  const replaced: string[] = [];

  for (const pick of picks) {
    const replacement =
      REPLACEMENT_WORDS[Math.floor(rng() * REPLACEMENT_WORDS.length)] ?? 'mechanism';
    const original = pick.token.text.replace(/[^A-Za-z]/gu, '');
    if (replacement.toLowerCase() === original.toLowerCase()) return null;
    quote += donor.text.slice(cursor, pick.token.start);
    quote += replacement;
    cursor = pick.token.end;
    lowerBoundEdits += Math.max(original.length, replacement.length);
    replaced.push(original.length > 0 ? original : pick.token.text);
  }
  quote += donor.text.slice(cursor);

  if (quote.length > MAX_QUOTE_CHARS || wordCount(quote) > MAX_QUOTE_WORDS) return null;
  const similarityCeiling = 1 - lowerBoundEdits / quote.length;
  if (similarityCeiling > MAX_NEGATIVE_SIMILARITY) return null;

  return {
    quote,
    note: `Negative example: ${donor.paperId} p${donor.page}, ${NEGATIVE_WORDS_CHANGED} words replaced.`,
  };
}

function chooseNotFound(
  paper: Paper,
  doc: DocIndex,
  rng: () => number,
  donors: readonly DonorSentence[],
): { claims: { donor: DonorSentence; quote: string; note: string }[]; rejected: number } {
  const ordered = shuffled(
    donors.filter((donor) => donor.paperId !== paper.id && wordCount(donor.text) >= 12),
    rng,
  );

  const claims: { donor: DonorSentence; quote: string; note: string }[] = [];
  const donorIds = new Set<string>();
  let rejected = 0;

  for (const donor of ordered) {
    if (claims.length >= NOT_FOUND_TARGET) break;
    if (donorIds.has(donor.paperId)) continue;

    const mutation = mutateReplaceWords(donor, rng);
    if (mutation === null) {
      rejected += 1;
      continue;
    }

    const match = resolveQuote(doc, mutation.quote, { pageHint: donor.page });
    if (match !== null) {
      rejected += 1;
      continue;
    }
    // A stronger guarantee than the gate needs: not even a 0.7-similar window
    // exists, so the rejection is about similarity, not the 25-word cap.
    const relaxed = resolveQuote(doc, mutation.quote, { pageHint: donor.page, minSimilarity: 0.7 });
    if (relaxed !== null) {
      rejected += 1;
      continue;
    }

    donorIds.add(donor.paperId);
    claims.push({ donor, ...mutation });
  }

  return { claims, rejected };
}

function labelFileFor(
  paper: Paper,
  extractor: string,
  seed: number,
  claims: LabelClaim[],
): LabelFile {
  return {
    paperId: paper.id,
    extractor,
    generator: `${GENERATOR_PATH}@${GENERATOR_MAJOR}.${seed}`,
    claims,
  };
}

function claim(
  id: string,
  quote: string,
  page: number,
  range: [number, number],
  note?: string,
): LabelClaim {
  return {
    id,
    quote,
    page,
    charStart: range[0],
    charEnd: range[1],
    expect: 'found',
    labeler: 'generator',
    checked: false,
    ...(note === undefined ? {} : { note }),
  };
}

async function readJson(path: string): Promise<unknown> {
  const text = new TextDecoder().decode(new Uint8Array(await readFile(path)));
  return JSON.parse(text);
}

async function extractAll(entries: readonly ManifestEntry[]): Promise<Paper[]> {
  const papers: Paper[] = [];

  for (const entry of entries) {
    const path = join(PDF_DIR, `${entry.id}.pdf`);
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await readFile(path));
    } catch {
      throw new Error(`cannot read ${path}; run: npm run fixtures:fetch`);
    }

    const started = performance.now();
    const result = await extractPaper(bytes);
    const elapsed = Math.round(performance.now() - started);
    const candidates = bodyCandidates(result);
    const pages = result.layout.pageCount;

    if (!result.extractorVersion.startsWith(`pdfjs-dist@${CONTRACT_MAJOR}`)) {
      throw new Error(
        `${entry.id}: extracted by ${result.extractorVersion}, outside the pdfjs-dist@${CONTRACT_MAJOR} generation`,
      );
    }
    if (candidates.length === 0) {
      throw new Error(`${entry.id}: no body sentence candidates; cannot label this paper`);
    }

    papers.push({
      id: entry.id,
      pages,
      docText: result.docText,
      items: result.layout.items,
      pageRanges: result.pages,
      pageLayouts: result.layout.pages,
      candidates,
    });
    console.log(
      `${entry.id}: ${pages} pages, ${result.docText.length} chars, ` +
        `${candidates.length} candidates, extracted in ${elapsed} ms`,
    );
  }

  return papers;
}

let resolveQuote: typeof import('../src/lib/anchor/resolve').resolveQuote;
let buildDocIndex: typeof import('../src/lib/anchor/docIndex').buildDocIndex;
let extractPaper: typeof import('../src/services/pdf/extract').extractPaper;
let EXTRACTED_BY: string;
/** Major pdf.js generation the app's extractor contract names, e.g. "5". */
let CONTRACT_MAJOR: string;

async function loadExtractor(): Promise<void> {
  const pdfjsPackage = (await readJson(PDFJS_PACKAGE_PATH)) as { version?: unknown };
  const version = typeof pdfjsPackage.version === 'string' ? pdfjsPackage.version : '';
  if (!/^[0-9]+(\.[0-9]+)*$/u.test(version)) {
    throw new Error(`cannot read a pdfjs-dist version from ${PDFJS_PACKAGE_PATH}`);
  }
  // schema.json names the extractor `<name>@<numeric version>`; the installed
  // pdfjs-dist version is what actually produced the text. The app's own
  // contract string (EXTRACTOR_VERSION, `pdfjs-dist@6.v1`) is not semver, so the
  // two are compared by pdf.js generation.
  EXTRACTED_BY = `pdfjs@${version}`;
  CONTRACT_MAJOR = version.split('.')[0] ?? '';

  const extractModule = '../src/services/pdf/extract.ts';
  const docIndexModule = '../src/lib/anchor/docIndex.ts';
  const resolveModule = '../src/lib/anchor/resolve.ts';

  ({ extractPaper } = await import(extractModule));
  ({ buildDocIndex } = await import(docIndexModule));
  ({ resolveQuote } = await import(resolveModule));
}

async function main(): Promise<number> {
  await loadExtractor();

  const schema = await readJson(SCHEMA_PATH);
  const manifest = await readJson(MANIFEST_PATH);
  if (!Array.isArray(manifest)) throw new Error(`${MANIFEST_PATH} is not an array`);
  const entries = manifest as ManifestEntry[];

  const papers = await extractAll(entries);
  const donors: DonorSentence[] = papers.flatMap((paper) =>
    paper.candidates.map((candidate) => ({
      paperId: paper.id,
      text: candidate.text,
      page: candidate.page,
    })),
  );

  let written = 0;
  let unchanged = 0;
  const summaries: string[] = [];

  for (const paper of papers) {
    const seed = SEED_BASE + Number(paper.id.slice(1));
    const rng = mulberry32(seed);
    const doc = buildDocIndex({
      docText: paper.docText,
      layout: { pageCount: paper.pages, pages: paper.pageLayouts, items: paper.items },
    });

    const found = chooseFound(paper, doc, rng);
    const usedStarts = new Set(found.chosen.map((candidate) => candidate.start));
    const fuzzy = chooseFuzzy(paper, doc, rng, usedStarts);
    const notFound = chooseNotFound(paper, doc, rng, donors);

    const claims: LabelClaim[] = [];
    for (const candidate of found.chosen) {
      claims.push(
        claim(
          `${paper.id}-c${String(claims.length + 1).padStart(2, '0')}`,
          candidate.text,
          candidate.page,
          [candidate.start, candidate.end],
        ),
      );
    }
    for (const entry of fuzzy.claims) {
      const built = claim(
        `${paper.id}-c${String(claims.length + 1).padStart(2, '0')}`,
        entry.quote,
        entry.candidate.page,
        [entry.candidate.start, entry.candidate.end],
        entry.note,
      );
      built.expect = 'fuzzy';
      claims.push(built);
    }
    for (const entry of notFound.claims) {
      claims.push({
        id: `${paper.id}-c${String(claims.length + 1).padStart(2, '0')}`,
        quote: entry.quote,
        page: entry.donor.page,
        expect: 'not-found',
        labeler: 'generator',
        checked: false,
        note: entry.note,
      });
    }

    const file = labelFileFor(paper, EXTRACTED_BY, seed, claims);
    for (const built of claims) {
      const words = wordCount(built.quote);
      if (words > MAX_QUOTE_WORDS || built.quote.length > MAX_QUOTE_CHARS) {
        throw new Error(
          `${built.id}: quote is ${words} words / ${built.quote.length} chars, over the resolver's limit`,
        );
      }
    }
    const issues = validateAgainstSchema(schema, file);
    if (issues.length > 0) {
      throw new Error(`${paper.id}: label file violates schema.json\n  ${issues.join('\n  ')}`);
    }

    const counts = {
      found: found.chosen.length,
      fuzzy: fuzzy.claims.length,
      notFound: notFound.claims.length,
    };
    if (
      counts.found < FOUND_TARGET ||
      counts.fuzzy < FUZZY_TARGET ||
      counts.notFound < NOT_FOUND_TARGET
    ) {
      console.warn(
        `${paper.id}: short of target (found ${counts.found}/${FOUND_TARGET}, ` +
          `fuzzy ${counts.fuzzy}/${FUZZY_TARGET}, not-found ${counts.notFound}/${NOT_FOUND_TARGET})`,
      );
    }

    const serialised = JSON.stringify(file, null, 2) + '\n';
    const path = join(LABEL_DIR, `${paper.id}.json`);
    let previous = '';
    try {
      previous = new TextDecoder().decode(new Uint8Array(await readFile(path)));
    } catch {
      previous = '';
    }
    if (previous === serialised) {
      unchanged += 1;
    } else {
      await writeFile(path, serialised, 'utf8');
      written += 1;
    }

    summaries.push(
      `${paper.id}: ${claims.length} labels (` +
        `${counts.found} found, ${counts.fuzzy} fuzzy, ${counts.notFound} not-found), ` +
        `rejected ${found.rejected + fuzzy.rejected + notFound.rejected}, ` +
        `${previous === serialised ? 'unchanged' : 'written'}`,
    );
  }

  // Manifest bookkeeping: fill measured page counts, keep every other byte.
  let pagesFilled = 0;
  for (const entry of entries) {
    const paper = papers.find((candidate) => candidate.id === entry.id);
    if (paper === undefined) throw new Error(`no extraction for manifest entry ${entry.id}`);
    if (entry.pages !== paper.pages) {
      entry.pages = paper.pages;
      pagesFilled += 1;
    }
  }
  const manifestText = JSON.stringify(entries, null, 2) + '\n';
  const previousManifest = new TextDecoder().decode(new Uint8Array(await readFile(MANIFEST_PATH)));
  const manifestChanged = previousManifest !== manifestText;
  if (manifestChanged) await writeFile(MANIFEST_PATH, manifestText, 'utf8');

  console.log('');
  for (const line of summaries) console.log(line);
  console.log('');
  console.log(
    `labels: ${papers.length} papers, ${written} file(s) written, ${unchanged} unchanged; ` +
      `manifest: ${pagesFilled} page count(s) filled${manifestChanged ? ', written' : ', unchanged'}`,
  );
  return 0;
}

const exitCode = await main().catch((error: unknown) => {
  console.error(
    `generate-labels failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  return 1;
});
process.exit(exitCode);
