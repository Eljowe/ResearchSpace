/**
 * reanchor.eval.ts — the M0.5 re-anchoring gate (docs/EVALS.md sections 3 and 7).
 *
 *   npm run eval:reanchor          # node tests/evals/reanchor.eval.ts
 *
 * For every fixture paper E01-E13 this extracts the PDF into document A, takes
 * the paper's labelled ranges as the anchors a brief would have stored (quote
 * from A, 32 chars of context on each side, rects from A's layout), then builds
 * document B from a mutated extraction that simulates what a changed extractor
 * version does:
 *
 *   (a) a 300-char header item is prepended to every page's first item range;
 *   (b) one interior body paragraph is deleted;
 *   (c) a synthetic paragraph is inserted between pages 2 and 3.
 *
 * On top of the extraction drift, every fourth stored anchor drifts its own
 * quote (one interior word replaced, never the document). Its exact pass must
 * fail and the context pass must recover the original range, so the reported
 * exact/context split is not degenerate.
 *
 * Each mutation is recorded as a splice on A's original offsets, so the eval
 * knows exactly how far every character moved and can map each label's range
 * into B before re-anchoring. A re-found anchor must overlap its mapped label
 * range, not merely resolve to something.
 *
 * Measured: re-found rate with the exact/context split, orphans with reasons,
 * the zero-dropped invariant (anchors in == outcomes out, every orphan stored
 * with an ISO timestamp and a reason), and p50/p95 latency. The gate is
 * re-found >= 99% with no silent drops; exit code 0 only then.
 *
 * Run it by plain Node; the app has no `@types/node` (tsconfig loads only
 * `vite/client`), so Node built-ins and `src/` modules are imported through
 * non-literal specifiers cast to the source types, as in `resolve.eval.ts`.
 */

import { z } from 'zod';
import type { ReanchorOutcome, StoredAnchor } from '../../src/lib/anchor/reanchor';
import type { DocIndex, LayoutItem, PaperLayout } from '../../src/lib/anchor/types';

const FIXTURE_DIR = 'tests/fixtures';
const PDF_DIR = `${FIXTURE_DIR}/pdfs`;
const LABEL_DIR = `${FIXTURE_DIR}/labels`;
const MANIFEST_PATH = `${FIXTURE_DIR}/manifest.json`;

const RE_FOUND_MIN = 0.99;
const CONTEXT_CHARS = 32;
/** The only reasons `reanchor` documents; anything else is a bug. */
const ORPHAN_REASONS = new Set(['no-exact', 'no-context', 'quote-missing']);

/** (a) Header text is exactly this long on every page. */
const HEADER_CHARS = 300;
/** (b) Paragraph deletion bounds, in characters and layout items. */
const DELETE_MIN_CHARS = 180;
const DELETE_MAX_CHARS = 2400;
const DELETE_MIN_ITEMS = 3;
const DELETE_MAX_ITEMS = 8;
/** Context kept intact around every label so (b) never destroys a backbone. */
const CONTEXT_GUARD = CONTEXT_CHARS;

/** (c) Inserted between the first items of pages 2 and 3. */
const INSERTED_PARAGRAPH =
  'This synthetic paragraph was inserted between pages by a changed extractor version so that ' +
  'every offset after it moves. It reuses no sentence from the corpus and no anchor points into ' +
  'it, which keeps the shift measurable without altering any quoted text. The evaluator records ' +
  'how many characters it adds and where the page boundary now falls.\n';

/** (d) Every fourth stored anchor drifts its quote by one interior word. */
const DRIFT_EVERY = 4;
/**
 * Replacement words, longest first. Replacing the anchor's longest interior
 * word keeps the edit distance small enough to stay above the 0.92 line below.
 */
const DRIFT_REPLACEMENTS = ['xylophone', 'marzipan', 'trellis', 'quasar', 'zephyr'] as const;
/** Context acceptance is 0.90; drift keeps a margin above it. */
const DRIFT_MIN_SIMILARITY = 0.92;

const manifestEntrySchema = z.object({
  id: z.string().regex(/^E[0-9]{2}$/u),
  tier: z.enum(['default', 'slow', 'extra']),
  pages: z.number().int().positive().nullable(),
});

const claimSchema = z.object({
  id: z.string(),
  quote: z.string().min(1),
  page: z.number().int().positive(),
  charStart: z.number().int().nonnegative().nullable().optional(),
  charEnd: z.number().int().nonnegative().nullable().optional(),
  expect: z.enum(['found', 'fuzzy', 'not-found']),
});

const labelFileSchema = z.object({
  paperId: z.string(),
  extractor: z.string(),
  generator: z.string(),
  claims: z.array(claimSchema).min(1),
});

type ManifestEntry = z.infer<typeof manifestEntrySchema>;
type ParsedClaim = z.infer<typeof claimSchema>;
type LabelFile = z.infer<typeof labelFileSchema>;

interface Span {
  start: number;
  end: number;
}

interface ExtractedDocument {
  docText: string;
  layout: PaperLayout;
}

interface AnchorRecord {
  claimId: string;
  /** The label range in A, before mutation. */
  expected: Span;
  anchor: StoredAnchor;
}

type SpliceKind = 'header' | 'delete' | 'insert';

interface Splice {
  kind: SpliceKind;
  page: number;
  at: number;
  remove: number;
  insert: string;
  /** Total order for splices that share an insertion point. */
  order: number;
}

interface MutationPlan {
  splices: Splice[];
  deleted: { page: number; length: number } | null;
}

interface MutatedDocument extends ExtractedDocument {
  plan: MutationPlan;
  /** Maps an offset in A to the same character in B. */
  mapOffset(offset: number): number;
}

interface PaperResult {
  id: string;
  tier: 'primary' | 'extra';
  anchors: number;
  exact: number;
  context: number;
  orphans: number;
  /** Anchors whose stored quote was drifted so only the context pass can find them. */
  drifted: number;
  /** Orphans that carried a documented reason and a UTC ISO timestamp. */
  orphansAccounted: number;
  reFound: number;
  exactRange: number;
  iouSum: number;
  dropped: number;
  orphanReasons: string[];
  latencies: number[];
  /** Mean and max |mapped start - stored start|, to show the mutations bite. */
  shiftSum: number;
  shiftMax: number;
  headers: number;
  headerChars: number;
  deletedChars: number;
  insertedChars: number;
  deletionApplied: boolean;
  failures: string[];
}

const nodeFsModule = 'node:fs/promises';
const nodeModuleModule = 'node:module';
const extractModulePath = '../../src/services/pdf/extract.ts';
const docIndexModulePath = '../../src/lib/anchor/docIndex.ts';
const reanchorModulePath = '../../src/lib/anchor/reanchor.ts';
const rectsModulePath = '../../src/lib/anchor/rects.ts';
const normalizeModulePath = '../../src/lib/text/normalize.ts';
const levenshteinModulePath = '../../src/lib/anchor/levenshtein.ts';

type ExtractModule = typeof import('../../src/services/pdf/extract');
type DocIndexModule = typeof import('../../src/lib/anchor/docIndex');
type ReanchorModule = typeof import('../../src/lib/anchor/reanchor');
type RectsModule = typeof import('../../src/lib/anchor/rects');
type NormalizeModule = typeof import('../../src/lib/text/normalize');
type LevenshteinModule = typeof import('../../src/lib/anchor/levenshtein');

interface NextResolve {
  (specifier: string, context: unknown): unknown;
}

interface HookHooks {
  resolve(specifier: string, context: unknown, nextResolve: NextResolve): unknown;
}

const { readFile } = (await import(nodeFsModule)) as {
  readFile: (path: string) => Promise<Uint8Array>;
};

const { registerHooks } = (await import(nodeModuleModule)) as {
  registerHooks: (hooks: HookHooks) => void;
};

registerHooks({
  resolve(specifier: string, context: unknown, nextResolve: NextResolve): unknown {
    try {
      return nextResolve(specifier, context);
    } catch (error: unknown) {
      if (!specifier.startsWith('.') || /\.[cm]?[jt]s$/u.test(specifier)) throw error;
      return nextResolve(`${specifier}.ts`, context);
    }
  },
});

const { extractPaper } = (await import(extractModulePath)) as ExtractModule;
const { buildDocIndex } = (await import(docIndexModulePath)) as DocIndexModule;
const { reanchor } = (await import(reanchorModulePath)) as ReanchorModule;
const { rectsForRange } = (await import(rectsModulePath)) as RectsModule;
const { normalize } = (await import(normalizeModulePath)) as NormalizeModule;
const { distance } = (await import(levenshteinModulePath)) as LevenshteinModule;

async function readText(path: string): Promise<string> {
  const bytes = await readFile(path);
  return new TextDecoder().decode(bytes);
}

async function readDocuments(): Promise<{
  entries: ManifestEntry[];
  labels: Map<string, LabelFile>;
}> {
  const manifest = z.array(manifestEntrySchema).parse(JSON.parse(await readText(MANIFEST_PATH)));

  const labels = new Map<string, LabelFile>();
  for (const entry of manifest) {
    const parsed = labelFileSchema.parse(
      JSON.parse(await readText(`${LABEL_DIR}/${entry.id}.json`)),
    );
    if (parsed.paperId !== entry.id) {
      throw new Error(`${entry.id}.json declares paperId ${parsed.paperId}`);
    }
    labels.set(entry.id, parsed);
  }
  return { entries: manifest, labels };
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

function labelRange(claim: ParsedClaim): Span | null {
  const { charStart, charEnd } = claim;
  if (typeof charStart !== 'number' || typeof charEnd !== 'number') return null;
  if (charEnd <= charStart) return null;
  return { start: charStart, end: charEnd };
}

/** The anchors document A would have persisted, one per range-bearing label. */
function buildAnchors(
  paperId: string,
  doc: ExtractedDocument,
  claims: ParsedClaim[],
): AnchorRecord[] {
  const records: AnchorRecord[] = [];

  for (const claim of claims) {
    const range = labelRange(claim);
    if (range === null) continue;

    const quote = doc.docText.slice(range.start, range.end);
    records.push({
      claimId: claim.id,
      expected: range,
      anchor: {
        sourceId: paperId,
        page: claim.page,
        rects: rectsForRange(doc.layout, range.start, range.end),
        quote,
        prefix: collapseWhitespace(
          doc.docText.slice(Math.max(0, range.start - CONTEXT_CHARS), range.start),
        ),
        suffix: collapseWhitespace(doc.docText.slice(range.end, range.end + CONTEXT_CHARS)),
        method: 'exact',
        confidence: 1,
        charStart: range.start,
        charEnd: range.end,
        sectionId: null,
      },
    });
  }

  return records;
}

function headerText(page: number): string {
  let text = `Synthetic page header ${page}, emitted by a changed extractor version. `;
  while (text.length < HEADER_CHARS) text += 'Page furniture for the re-anchoring eval. ';
  return text.slice(0, HEADER_CHARS);
}

/** Similarity of two strings, or 0 when it cannot reach `floor`. */
function similarityAbove(a: string, b: string, floor: number): number {
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1;
  const allowed = Math.floor((1 - floor) * maxLen + 1e-9);
  const edits = distance(a, b, allowed);
  if (edits > allowed) return 0;
  return 1 - edits / maxLen;
}

/**
 * (d) Drift one word of the stored quote, leaving the document alone. The
 * longest interior word goes first, and each replacement is scored against the
 * original quote so the drift stays above the context pass's 0.90 line; a quote
 * that cannot drift that gently is left exact.
 */
function driftQuote(quote: string): string | null {
  const tokens = [...quote.matchAll(/\S+/gu)].map((match) => ({
    text: match[0],
    start: match.index,
    end: match.index + match[0].length,
  }));
  const interior = tokens
    .map((token, index) => ({ token, index }))
    .filter(({ index }) => index >= 1 && index <= tokens.length - 2)
    .sort((a, b) => b.token.text.length - a.token.text.length || a.index - b.index);

  const quoteNorm = normalize(quote).norm;
  for (const { token } of interior) {
    for (const replacement of DRIFT_REPLACEMENTS) {
      const drifted = quote.slice(0, token.start) + replacement + quote.slice(token.end);
      const similarity = similarityAbove(normalize(drifted).norm, quoteNorm, DRIFT_MIN_SIMILARITY);
      if (similarity >= DRIFT_MIN_SIMILARITY) return drifted;
    }
  }
  return null;
}

/** True when the span, widened by `guard` on both sides, touches any label. */
function guardedOverlap(start: number, end: number, ranges: readonly Span[]): boolean {
  return ranges.some(
    (range) => start < range.end + CONTEXT_GUARD && range.start - CONTEXT_GUARD < end,
  );
}

function firstItemByPage(items: readonly LayoutItem[]): Map<number, LayoutItem> {
  const first = new Map<number, LayoutItem>();
  for (const item of items) {
    if (!first.has(item.page)) first.set(item.page, item);
  }
  return first;
}

function itemsByPage(items: readonly LayoutItem[]): Map<number, LayoutItem[]> {
  const grouped = new Map<number, LayoutItem[]>();
  for (const item of items) {
    const list = grouped.get(item.page);
    if (list === undefined) grouped.set(item.page, [item]);
    else list.push(item);
  }
  return grouped;
}

/**
 * (b) One interior paragraph: a run of consecutive items on a middle page,
 * away from every label and its context, so the deletion measures offset drift
 * rather than destroying the quote it is supposed to re-find. Pages are tried
 * from the middle outwards, windows from the top down, so the choice is fixed.
 */
function chooseDeletion(
  doc: ExtractedDocument,
  ranges: readonly Span[],
): { page: number; at: number; length: number } | null {
  const { pageCount } = doc.layout;
  if (pageCount < 3) return null;

  const middle = Math.floor((pageCount + 1) / 2);
  const order: number[] = [];
  for (let delta = 0; delta < pageCount; delta += 1) {
    const before = middle - delta;
    const after = middle + delta;
    if (before >= 2 && before <= pageCount - 1) order.push(before);
    if (after !== before && after >= 2 && after <= pageCount - 1) order.push(after);
  }

  const grouped = itemsByPage(doc.layout.items);
  for (const page of order) {
    const pageItems = grouped.get(page) ?? [];
    for (let start = 1; start + DELETE_MIN_ITEMS <= pageItems.length; start += 1) {
      for (let count = DELETE_MIN_ITEMS; count <= DELETE_MAX_ITEMS; count += 1) {
        const window = pageItems.slice(start, start + count);
        if (window.length < DELETE_MIN_ITEMS) break;
        const first = window[0];
        const last = window[window.length - 1];
        if (first === undefined || last === undefined) continue;

        const at = first.charStart;
        const length = last.charEnd - at;
        if (length < DELETE_MIN_CHARS || length > DELETE_MAX_CHARS) continue;
        if (guardedOverlap(at, at + length, ranges)) continue;
        return { page, at, length };
      }
    }
  }
  return null;
}

function planMutation(doc: ExtractedDocument, ranges: readonly Span[]): MutationPlan {
  const splices: Splice[] = [];
  const firsts = firstItemByPage(doc.layout.items);

  for (let page = 1; page <= doc.layout.pageCount; page += 1) {
    const item = firsts.get(page);
    if (item === undefined) continue;
    splices.push({
      kind: 'header',
      page,
      at: item.charStart,
      remove: 0,
      insert: headerText(page),
      order: page,
    });
  }

  let deleted: MutationPlan['deleted'] = null;
  const deletion = chooseDeletion(doc, ranges);
  if (deletion !== null) {
    splices.push({
      kind: 'delete',
      page: deletion.page,
      at: deletion.at,
      remove: deletion.length,
      insert: '',
      order: 10_000,
    });
    deleted = { page: deletion.page, length: deletion.length };
  }

  const pageThree = firsts.get(3);
  if (pageThree !== undefined && doc.layout.pageCount >= 3) {
    splices.push({
      kind: 'insert',
      page: 3,
      at: pageThree.charStart,
      remove: 0,
      insert: INSERTED_PARAGRAPH,
      order: 20_000,
    });
  }

  return { splices, deleted };
}

/** Apply the plan and rebuild the text layer: splices carry offsets with them. */
function mutateDocument(doc: ExtractedDocument, plan: MutationPlan): MutatedDocument {
  const sorted = plan.splices.slice().sort((a, b) => a.at - b.at || a.order - b.order);
  const placed: { splice: Splice; newAt: number }[] = [];

  let text = '';
  let cursor = 0;
  for (const splice of sorted) {
    if (splice.at < cursor) throw new Error('mutation splices overlap');
    text += doc.docText.slice(cursor, splice.at);
    placed.push({ splice, newAt: text.length });
    text += splice.insert;
    cursor = splice.at + splice.remove;
  }
  text += doc.docText.slice(cursor);

  const mapOffset = (offset: number): number => {
    let shift = 0;
    for (const entry of placed) {
      const { splice } = entry;
      const end = splice.at + splice.remove;
      if (offset >= end) {
        shift += splice.insert.length - splice.remove;
      } else if (offset > splice.at) {
        // Inside a deletion: collapse to the cut.
        return entry.newAt + Math.min(offset - splice.at, splice.insert.length);
      } else {
        break;
      }
    }
    return offset + shift;
  };

  const items: LayoutItem[] = [];
  for (const item of doc.layout.items) {
    const start = mapOffset(item.charStart);
    const end = mapOffset(item.charEnd);
    if (end <= start) continue; // the whole item sat in the deleted paragraph
    items.push({ ...item, charStart: start, charEnd: end, str: text.slice(start, end) });
  }

  for (const entry of placed) {
    const { splice } = entry;
    if (splice.kind === 'header') {
      items.push({
        page: splice.page,
        x: 72,
        y: 32,
        w: 460,
        h: 10,
        str: splice.insert,
        charStart: entry.newAt,
        charEnd: entry.newAt + splice.insert.length,
        fontSize: 10,
        bold: false,
      });
    } else if (splice.kind === 'insert') {
      items.push({
        page: splice.page,
        x: 72,
        y: 62,
        w: 460,
        h: 10,
        str: splice.insert.trimEnd(),
        charStart: entry.newAt,
        charEnd: entry.newAt + splice.insert.trimEnd().length,
        fontSize: 10,
        bold: false,
      });
    }
  }

  items.sort((a, b) => a.charStart - b.charStart);

  return {
    docText: text,
    layout: { pageCount: doc.layout.pageCount, pages: doc.layout.pages, items },
    plan,
    mapOffset,
  };
}

function overlapLength(a: Span, b: Span): number {
  return Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
}

function intersectionOverUnion(a: Span, b: Span): number {
  const intersection = overlapLength(a, b);
  if (intersection === 0) return 0;
  const union = Math.max(a.end, b.end) - Math.min(a.start, b.start);
  return union === 0 ? 0 : intersection / union;
}

/** Nearest-rank percentile, as in `resolve.eval.ts`. */
function percentile(values: readonly number[], fraction: number): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[rank] ?? 0;
}

function emptyResult(id: string, tier: 'primary' | 'extra'): PaperResult {
  return {
    id,
    tier,
    anchors: 0,
    exact: 0,
    context: 0,
    orphans: 0,
    drifted: 0,
    orphansAccounted: 0,
    reFound: 0,
    exactRange: 0,
    iouSum: 0,
    dropped: 0,
    orphanReasons: [],
    latencies: [],
    shiftSum: 0,
    shiftMax: 0,
    headers: 0,
    headerChars: 0,
    deletedChars: 0,
    insertedChars: 0,
    deletionApplied: false,
    failures: [],
  };
}

function isIsoUtc(value: string): boolean {
  const parsed = Date.parse(value);
  return !Number.isNaN(parsed) && value.endsWith('Z');
}

async function evaluatePaper(entry: ManifestEntry, labels: LabelFile): Promise<PaperResult> {
  const tier = entry.tier === 'extra' ? 'extra' : 'primary';
  const result = emptyResult(entry.id, tier);

  const bytes = new Uint8Array(await readFile(`${PDF_DIR}/${entry.id}.pdf`));
  const extraction = await extractPaper(bytes);
  if (entry.pages !== null && extraction.layout.pageCount !== entry.pages) {
    throw new Error(
      `${entry.id}: extracted ${extraction.layout.pageCount} pages, manifest says ${entry.pages}`,
    );
  }

  const docA = buildDocIndex({ docText: extraction.docText, layout: extraction.layout });
  const anchorRecords = buildAnchors(entry.id, extraction, labels.claims);
  if (anchorRecords.length === 0) throw new Error(`${entry.id}: no labelled anchor ranges`);

  // A label whose quote is not verbatim in A is a stale fixture, not a
  // resolver result: stop rather than measure the wrong pair.
  for (const record of anchorRecords) {
    const present = docA.norm.indexOf(normalize(record.anchor.quote).norm);
    if (present === -1) {
      throw new Error(`${record.claimId}: label quote is absent from document A`);
    }
  }

  // (d) Drift every fourth stored quote; the document is untouched, so only
  // the context pass can put these anchors back on their range.
  for (let index = 0; index < anchorRecords.length; index += 1) {
    if (index % DRIFT_EVERY !== DRIFT_EVERY - 1) continue;
    const record = anchorRecords[index];
    if (record === undefined) continue;
    const drifted = driftQuote(record.anchor.quote);
    if (drifted === null) continue;
    anchorRecords[index] = { ...record, anchor: { ...record.anchor, quote: drifted } };
    result.drifted += 1;
  }

  const plan = planMutation(
    extraction,
    anchorRecords.map((record) => record.expected),
  );
  const mutated = mutateDocument(extraction, plan);
  const docB: DocIndex = buildDocIndex({ docText: mutated.docText, layout: mutated.layout });

  result.headers = plan.splices.filter((splice) => splice.kind === 'header').length;
  result.headerChars = result.headers * HEADER_CHARS;
  result.deletedChars = plan.deleted?.length ?? 0;
  result.deletionApplied = plan.deleted !== null;
  result.insertedChars =
    plan.splices.find((splice) => splice.kind === 'insert')?.insert.length ?? 0;

  for (const record of anchorRecords) {
    const expected: Span = {
      start: mutated.mapOffset(record.expected.start),
      end: mutated.mapOffset(record.expected.end),
    };
    result.anchors += 1;
    result.shiftSum += Math.abs(expected.start - record.expected.start);
    result.shiftMax = Math.max(result.shiftMax, Math.abs(expected.start - record.expected.start));

    if (expected.end <= expected.start) {
      throw new Error(`${record.claimId}: the mutation collapsed the label range`);
    }

    const started = performance.now();
    const outcome: ReanchorOutcome = reanchor(record.anchor, docB);
    result.latencies.push(performance.now() - started);

    if (outcome.status === 'orphan') {
      result.orphans += 1;
      result.orphanReasons.push(outcome.reason);
      const accounted = ORPHAN_REASONS.has(outcome.reason) && isIsoUtc(outcome.orphanedAt);
      if (accounted) result.orphansAccounted += 1;
      else {
        result.failures.push(
          `${record.claimId}: orphan (${outcome.reason}) at ${outcome.orphanedAt} ` +
            'is not a documented reason with a UTC ISO-8601 timestamp',
        );
      }
      continue;
    }

    if (outcome.method === 'exact') result.exact += 1;
    else result.context += 1;

    const matched: Span = { start: outcome.match.charStart, end: outcome.match.charEnd };
    if (overlapLength(matched, expected) === 0) {
      result.failures.push(
        `${record.claimId}: ${outcome.method} match ${matched.start}..${matched.end} misses ` +
          `the mapped range ${expected.start}..${expected.end}`,
      );
      continue;
    }

    result.reFound += 1;
    result.iouSum += intersectionOverUnion(matched, expected);
    if (matched.start === expected.start && matched.end === expected.end) result.exactRange += 1;
  }

  // Every anchor must have produced exactly one outcome. This can only fail if
  // a future edit loses a record, so it is the eval's zero-dropped assertion.
  const accounted = result.exact + result.context + result.orphans;
  if (accounted !== result.anchors) {
    result.dropped += result.anchors - accounted;
    result.failures.push(
      `${result.anchors - accounted} anchor(s) produced no outcome (in ${result.anchors}, out ${accounted})`,
    );
  }

  return result;
}

interface Totals {
  papers: number;
  anchors: number;
  exact: number;
  context: number;
  orphans: number;
  drifted: number;
  orphansAccounted: number;
  reFound: number;
  exactRange: number;
  iouSum: number;
  dropped: number;
  shiftSum: number;
  shiftMax: number;
  headers: number;
  headerChars: number;
  deletedChars: number;
  insertedChars: number;
  deletions: number;
  latencies: number[];
}

function totalsOf(results: readonly PaperResult[]): Totals {
  const totals: Totals = {
    papers: results.length,
    anchors: 0,
    exact: 0,
    context: 0,
    orphans: 0,
    drifted: 0,
    orphansAccounted: 0,
    reFound: 0,
    exactRange: 0,
    iouSum: 0,
    dropped: 0,
    shiftSum: 0,
    shiftMax: 0,
    headers: 0,
    headerChars: 0,
    deletedChars: 0,
    insertedChars: 0,
    deletions: 0,
    latencies: [],
  };
  for (const result of results) {
    totals.anchors += result.anchors;
    totals.exact += result.exact;
    totals.context += result.context;
    totals.orphans += result.orphans;
    totals.drifted += result.drifted;
    totals.orphansAccounted += result.orphansAccounted;
    totals.reFound += result.reFound;
    totals.exactRange += result.exactRange;
    totals.iouSum += result.iouSum;
    totals.dropped += result.dropped;
    totals.shiftSum += result.shiftSum;
    totals.shiftMax = Math.max(totals.shiftMax, result.shiftMax);
    totals.headers += result.headers;
    totals.headerChars += result.headerChars;
    totals.deletedChars += result.deletedChars;
    totals.insertedChars += result.insertedChars;
    if (result.deletionApplied) totals.deletions += 1;
    totals.latencies.push(...result.latencies);
  }
  return totals;
}

function reFoundRate(totals: Totals): number | null {
  if (totals.anchors === 0) return null;
  return totals.reFound / totals.anchors;
}

function meanIou(totals: Totals): number | null {
  if (totals.reFound === 0) return null;
  return totals.iouSum / totals.reFound;
}

function pct(value: number | null): string {
  return value === null ? '-' : (value * 100).toFixed(1);
}

function ms(value: number): string {
  return value.toFixed(2);
}

function count(value: number): string {
  return value.toLocaleString('en-US');
}

const COLUMN_WIDTHS = [5, 7, 5, 5, 4, 4, 9, 7, 7, 8, 8] as const;

function tableRow(cells: readonly string[]): string {
  return cells
    .map((cell, index) => {
      const width = COLUMN_WIDTHS[index] ?? 0;
      return index === 0 ? cell.padEnd(width) : cell.padStart(width);
    })
    .join(' ');
}

function summaryRow(label: string, totals: Totals): string {
  return tableRow([
    label,
    String(totals.anchors),
    String(totals.drifted),
    String(totals.exact),
    String(totals.context),
    String(totals.orphans),
    pct(reFoundRate(totals)),
    pct(totals.reFound === 0 ? null : totals.exactRange / totals.reFound),
    totals.anchors === 0 ? '0' : (totals.shiftSum / totals.anchors).toFixed(0),
    ms(percentile(totals.latencies, 0.5)),
    ms(percentile(totals.latencies, 0.95)),
  ]);
}

function paperRow(result: PaperResult): string {
  return summaryRow(result.id, totalsOf([result]));
}

function gateLine(name: string, threshold: string, measured: string, pass: boolean): string {
  return `  ${name.padEnd(34)} ${threshold.padEnd(10)} ${measured.padStart(8)}   ${pass ? 'PASS' : 'FAIL'}`;
}

function setExitCode(code: number): void {
  const host = globalThis as { process?: { exitCode?: number } };
  if (host.process !== undefined) host.process.exitCode = code;
}

async function main(): Promise<void> {
  const { entries, labels } = await readDocuments();
  const first = labels.get(entries[0]?.id ?? '');

  console.log(`Re-anchor eval - extractor ${first?.extractor ?? '?'}`);
  console.log(`Labels: ${first?.generator ?? '?'}`);
  console.log('');

  const results: PaperResult[] = [];
  for (const entry of entries) {
    const labelFile = labels.get(entry.id);
    if (labelFile === undefined) throw new Error(`no labels for ${entry.id}`);
    results.push(await evaluatePaper(entry, labelFile));
  }

  const totals = totalsOf(results);
  const primary = totalsOf(results.filter((result) => result.tier === 'primary'));

  console.log(
    tableRow([
      'paper',
      'anchors',
      'drift',
      'exact',
      'ctx',
      'orph',
      'refound%',
      'range%',
      'shift',
      'p50 ms',
      'p95 ms',
    ]),
  );
  for (const result of results) console.log(paperRow(result));
  console.log('');
  console.log(summaryRow('gate', primary));
  console.log(summaryRow('overall', totals));
  console.log('');

  console.log('Mutation effects on offsets (document A -> B; A is the real extraction):');
  console.log(
    `  (a) ${HEADER_CHARS}-char header at every page's first item   ` +
      `${totals.headers} splices   +${count(totals.headerChars)} chars   ` +
      `items on page p shift by ${HEADER_CHARS} * (headers at or before them)`,
  );
  console.log(
    `  (b) one interior body paragraph deleted       ` +
      `${totals.deletions}/${totals.papers} papers   -${count(totals.deletedChars)} chars   ` +
      `offsets after each cut shift back by the deleted length`,
  );
  console.log(
    `  (c) synthetic paragraph before page 3         ` +
      `${count(totals.insertedChars)} chars   offsets from page 3's first item shift forward`,
  );
  console.log(
    `  (d) stored quote drift, every ${DRIFT_EVERY}th anchor    ` +
      `${totals.drifted}/${totals.anchors} anchors   one interior word replaced, ` +
      `drift scored >= ${DRIFT_MIN_SIMILARITY.toFixed(2)} so the context pass recovers it`,
  );
  console.log(
    `  anchors: mean |mapped start - stored start| ${(totals.shiftSum / totals.anchors).toFixed(0)} chars, ` +
      `max ${count(totals.shiftMax)} chars.`,
  );
  console.log('');

  const unresolved = results.filter((result) => result.orphans > 0);
  if (unresolved.length > 0) {
    console.log('Orphans (never dropped; stored with orphanedAt and a reason):');
    for (const result of unresolved) {
      const counts = new Map<string, number>();
      for (const reason of result.orphanReasons) {
        counts.set(reason, (counts.get(reason) ?? 0) + 1);
      }
      const detail = [...counts.entries()].map(([reason, n]) => `${reason} ${n}`).join(', ');
      console.log(`  ${result.id}: ${result.orphans} of ${result.anchors} (${detail})`);
    }
    console.log('');
  } else {
    console.log(
      'Orphans: none. Every anchor was re-found; the orphan path is covered by unit tests.',
    );
    console.log('');
  }

  const failures = results.flatMap((result) => result.failures);
  if (failures.length > 0) {
    console.log(`Misses (${failures.length}):`);
    for (const failure of failures.slice(0, 20)) console.log(`  ${failure}`);
    if (failures.length > 20) console.log(`  ... ${failures.length - 20} more`);
    console.log('');
  }

  const reFound = reFoundRate(totals);
  const iou = meanIou(totals);
  const reFoundPass = reFound !== null && reFound >= RE_FOUND_MIN;
  const droppedPass = totals.dropped === 0;
  const orphansPass = totals.orphansAccounted === totals.orphans;

  console.log(
    `Re-found ranges equal the mapped label range: ${totals.exactRange}/${totals.reFound} ` +
      `(mean IoU ${iou === null ? '-' : iou.toFixed(3)}).`,
  );
  console.log(
    `Split: ${totals.context}/${totals.drifted} drifted anchors recovered by context, ` +
      `${totals.exact}/${totals.anchors - totals.drifted} undrifted anchors re-found exactly.`,
  );
  console.log(
    `Latency over ${totals.latencies.length} re-anchor calls: ` +
      `p50 ${ms(percentile(totals.latencies, 0.5))} ms, ` +
      `p95 ${ms(percentile(totals.latencies, 0.95))} ms.`,
  );
  console.log('');

  console.log('Gates');
  console.log(gateLine('re-found, E01-E13', '>= 99.0%', `${pct(reFound)}%`, reFoundPass));
  console.log(gateLine('claims dropped', '== 0', String(totals.dropped), droppedPass));
  console.log(
    gateLine(
      'orphans with reason + time',
      '== orphans',
      `${totals.orphansAccounted}/${totals.orphans}`,
      orphansPass,
    ),
  );

  const passed = reFoundPass && droppedPass && orphansPass;
  console.log('');
  console.log(`Result: ${passed ? 'PASS' : 'FAIL'}`);
  setExitCode(passed ? 0 : 1);
}

await main().catch((error: unknown) => {
  console.error(`reanchor eval failed: ${error instanceof Error ? error.message : String(error)}`);
  setExitCode(1);
});
