/**
 * resolve.eval.ts — the M0.5 anchor gate (docs/EVALS.md sections 3 and 7).
 *
 *   npm run eval:anchors          # node tests/evals/resolve.eval.ts
 *
 * For every frozen label in `tests/fixtures/labels/` this extracts the paper,
 * builds its `DocIndex`, then times one `resolveQuote(doc, quote, { pageHint })`
 * call. The recorded page is only a hint, as in the app: it may reorder
 * candidates but never accept or reject one.
 *
 * Measured, per paper and overall:
 * - match rate: `found` labels resolved (method exact/fuzzy) inside or
 *   overlapping the recorded range, plus `fuzzy` labels resolved with method
 *   `fuzzy` overlapping it, over all labels that must resolve;
 * - range precision: matched `found` labels whose charStart/charEnd equal the
 *   recorded range exactly (mean IoU as a secondary line);
 * - false positives: `not-found` labels that resolved non-null (must be 0);
 * - latency p50/p95 of the resolve calls.
 *
 * The gate covers E01-E10; E11-E13 (`tier: extra`) are printed on a secondary
 * line. Exit code 0 only when match >= 95%, range precision >= 99% and no
 * negative example resolves. Prints a table, no JSON (tests/evals/last-run/
 * writing arrives with the spike report task, M0.5-05).
 *
 * Run it by plain Node; the app has no `@types/node` (tsconfig loads only
 * `vite/client`), so Node built-ins and `src/` modules are imported through
 * non-literal specifiers cast to the source types. The hook is the same
 * extensionless-import retry `scripts/lib/ts-hook.ts` installs for the scripts;
 * it is repeated here because importing that file would pull `node:module`
 * types into `tsc`.
 */

import { z } from 'zod';
import type { DocIndex } from '../../src/lib/anchor/types';

const FIXTURE_DIR = 'tests/fixtures';
const PDF_DIR = `${FIXTURE_DIR}/pdfs`;
const LABEL_DIR = `${FIXTURE_DIR}/labels`;
const MANIFEST_PATH = `${FIXTURE_DIR}/manifest.json`;

const MATCH_RATE_MIN = 0.95;
const RANGE_PRECISION_MIN = 0.99;
const FALSE_POSITIVES_MAX = 0;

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

interface PaperResult {
  id: string;
  tier: 'primary' | 'extra';
  labels: number;
  found: number;
  foundPass: number;
  exactRange: number;
  iouSum: number;
  fuzzy: number;
  fuzzyPass: number;
  negative: number;
  falsePositives: number;
  latencies: number[];
  failures: string[];
}

interface Totals {
  papers: number;
  labels: number;
  found: number;
  foundPass: number;
  exactRange: number;
  iouSum: number;
  fuzzy: number;
  fuzzyPass: number;
  negative: number;
  falsePositives: number;
  latencies: number[];
}

const nodeFsModule = 'node:fs/promises';
const nodeModuleModule = 'node:module';
const extractModulePath = '../../src/services/pdf/extract.ts';
const docIndexModulePath = '../../src/lib/anchor/docIndex.ts';
const resolveModulePath = '../../src/lib/anchor/resolve.ts';

type ExtractModule = typeof import('../../src/services/pdf/extract');
type DocIndexModule = typeof import('../../src/lib/anchor/docIndex');
type ResolveModule = typeof import('../../src/lib/anchor/resolve');

interface NextResolve {
  (specifier: string, context: unknown): unknown;
}

interface HookHooks {
  resolve(specifier: string, context: unknown, nextResolve: NextResolve): unknown;
}

const { readFile } = (await import(nodeFsModule)) as {
  readFile: (path: string) => Promise<Uint8Array>;
};

// Registered before the first import of `src/`; it only retries relative
// specifiers Node itself could not resolve, appending `.ts`.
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
const { resolveQuote } = (await import(resolveModulePath)) as ResolveModule;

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

function labelRange(claim: ParsedClaim): Span | null {
  const { charStart, charEnd } = claim;
  if (typeof charStart !== 'number' || typeof charEnd !== 'number') return null;
  if (charEnd <= charStart) return null;
  return { start: charStart, end: charEnd };
}

function spanOf(match: { charStart: number; charEnd: number }): Span {
  return { start: match.charStart, end: match.charEnd };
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

/** Nearest-rank percentile: p95 of 15 values is the 15th, not an interpolation. */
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
    labels: 0,
    found: 0,
    foundPass: 0,
    exactRange: 0,
    iouSum: 0,
    fuzzy: 0,
    fuzzyPass: 0,
    negative: 0,
    falsePositives: 0,
    latencies: [],
    failures: [],
  };
}

function describeMatch(
  match: { method: string; charStart: number; charEnd: number } | null,
): string {
  if (match === null) return 'null';
  return `${match.method} ${match.charStart}..${match.charEnd}`;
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
  const doc: DocIndex = buildDocIndex({
    docText: extraction.docText,
    layout: extraction.layout,
  });

  for (const claim of labels.claims) {
    // The label contract requires a page on every claim, so the hint is always
    // passed; for a `not-found` label it is the donor paper's page.
    const started = performance.now();
    const match = resolveQuote(doc, claim.quote, { pageHint: claim.page });
    const elapsed = performance.now() - started;
    result.latencies.push(elapsed);
    result.labels += 1;

    const range = labelRange(claim);

    if (claim.expect === 'not-found') {
      result.negative += 1;
      if (match !== null) {
        result.falsePositives += 1;
        result.failures.push(
          `${claim.id} not-found resolved as ${describeMatch(match)} ` +
            `(similarity ${match.confidence})`,
        );
      }
      continue;
    }

    if (claim.expect === 'found') {
      result.found += 1;
      const matched =
        match !== null &&
        (match.method === 'exact' || match.method === 'fuzzy') &&
        range !== null &&
        overlapLength(spanOf(match), range) > 0;
      if (matched && match !== null && range !== null) {
        result.foundPass += 1;
        if (match.charStart === range.start && match.charEnd === range.end) {
          result.exactRange += 1;
        }
        result.iouSum += intersectionOverUnion(spanOf(match), range);
      } else {
        result.failures.push(
          `${claim.id} found expected ${range === null ? '?' : `${range.start}..${range.end}`}, ` +
            `got ${describeMatch(match)}`,
        );
      }
      continue;
    }

    result.fuzzy += 1;
    const matched =
      match !== null &&
      match.method === 'fuzzy' &&
      range !== null &&
      overlapLength(spanOf(match), range) > 0;
    if (matched) {
      result.fuzzyPass += 1;
    } else {
      result.failures.push(
        `${claim.id} fuzzy expected ${range === null ? '?' : `${range.start}..${range.end}`}, ` +
          `got ${describeMatch(match)}`,
      );
    }
  }

  return result;
}

function totalsOf(results: readonly PaperResult[]): Totals {
  const totals: Totals = {
    papers: results.length,
    labels: 0,
    found: 0,
    foundPass: 0,
    exactRange: 0,
    iouSum: 0,
    fuzzy: 0,
    fuzzyPass: 0,
    negative: 0,
    falsePositives: 0,
    latencies: [],
  };
  for (const result of results) {
    totals.labels += result.labels;
    totals.found += result.found;
    totals.foundPass += result.foundPass;
    totals.exactRange += result.exactRange;
    totals.iouSum += result.iouSum;
    totals.fuzzy += result.fuzzy;
    totals.fuzzyPass += result.fuzzyPass;
    totals.negative += result.negative;
    totals.falsePositives += result.falsePositives;
    totals.latencies.push(...result.latencies);
  }
  return totals;
}

function matchRate(totals: Totals): number | null {
  const resolvable = totals.found + totals.fuzzy;
  if (resolvable === 0) return null;
  return (totals.foundPass + totals.fuzzyPass) / resolvable;
}

function rangePrecision(totals: Totals): number | null {
  if (totals.foundPass === 0) return null;
  return totals.exactRange / totals.foundPass;
}

function meanIou(totals: Totals): number | null {
  if (totals.foundPass === 0) return null;
  return totals.iouSum / totals.foundPass;
}

function pct(value: number | null): string {
  return value === null ? '-' : (value * 100).toFixed(1);
}

function ms(value: number): string {
  return value.toFixed(2);
}

const COLUMN_WIDTHS = [5, 7, 5, 5, 4, 7, 7, 3, 8, 8, 8] as const;

function tableRow(cells: readonly string[]): string {
  return cells
    .map((cell, index) => {
      const width = COLUMN_WIDTHS[index] ?? 0;
      return index === 1 ? cell.padEnd(width) : cell.padStart(width);
    })
    .join(' ');
}

function summaryRow(label: string, tier: string, totals: Totals): string {
  return tableRow([
    label,
    tier,
    String(totals.labels),
    String(totals.found),
    String(totals.fuzzy),
    String(totals.negative),
    pct(matchRate(totals)),
    pct(rangePrecision(totals)),
    String(totals.falsePositives),
    ms(percentile(totals.latencies, 0.5)),
    ms(percentile(totals.latencies, 0.95)),
  ]);
}

function paperRow(result: PaperResult): string {
  return summaryRow(result.id, result.tier, {
    papers: 1,
    labels: result.labels,
    found: result.found,
    foundPass: result.foundPass,
    exactRange: result.exactRange,
    iouSum: result.iouSum,
    fuzzy: result.fuzzy,
    fuzzyPass: result.fuzzyPass,
    negative: result.negative,
    falsePositives: result.falsePositives,
    latencies: result.latencies,
  });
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

  console.log(`Anchor resolve eval - extractor ${first?.extractor ?? '?'}`);
  console.log(`Labels: ${first?.generator ?? '?'}`);
  console.log('');

  const results: PaperResult[] = [];
  for (const entry of entries) {
    const labelFile = labels.get(entry.id);
    if (labelFile === undefined) throw new Error(`no labels for ${entry.id}`);
    results.push(await evaluatePaper(entry, labelFile));
  }

  const primary = results.filter((result) => result.tier === 'primary');
  const extra = results.filter((result) => result.tier === 'extra');
  const all = results;

  console.log(
    tableRow([
      'paper',
      'tier',
      'n',
      'fnd',
      'fzy',
      'neg',
      'match%',
      'range%',
      'fp',
      'p50 ms',
      'p95 ms',
    ]),
  );
  for (const result of results) console.log(paperRow(result));
  console.log('');
  const primaryTotals = totalsOf(primary);
  const extraTotals = totalsOf(extra);
  const allTotals = totalsOf(all);
  const primaryLabel = `${primary[0]?.id ?? 'E01'}-${primary.at(-1)?.id ?? 'E10'}`;
  const extraLabel =
    extra.length === 0 ? 'extra' : `${extra[0]?.id ?? '?'}-${extra.at(-1)?.id ?? '?'}`;
  console.log(summaryRow(primaryLabel, 'gate', primaryTotals));
  console.log(summaryRow(extraLabel, 'extra', extraTotals));
  console.log(
    summaryRow(`${primary[0]?.id ?? 'E01'}-${all.at(-1)?.id ?? 'E13'}`, 'overall', allTotals),
  );
  console.log('');

  const primaryMatch = matchRate(primaryTotals);
  const primaryPrecision = rangePrecision(primaryTotals);
  const primaryIou = meanIou(primaryTotals);

  console.log(
    `Range precision is exact charStart/charEnd on matched found labels; ` +
      `mean IoU E01-E10 ${primaryIou === null ? '-' : primaryIou.toFixed(3)}.`,
  );
  console.log(
    `Fuzzy labels resolved with method fuzzy: ${primaryTotals.fuzzyPass}/${primaryTotals.fuzzy} ` +
      `(E01-E10), ${extraTotals.fuzzyPass}/${extraTotals.fuzzy} (extra).`,
  );
  console.log(
    `False positives: ${primaryTotals.falsePositives}/${primaryTotals.negative} (E01-E10), ` +
      `${extraTotals.falsePositives}/${extraTotals.negative} (extra).`,
  );
  console.log(
    `Latency over ${allTotals.latencies.length} resolve calls: ` +
      `p50 ${ms(percentile(allTotals.latencies, 0.5))} ms, ` +
      `p95 ${ms(percentile(allTotals.latencies, 0.95))} ms.`,
  );
  console.log('');

  const failures = results.flatMap((result) => result.failures);
  if (failures.length > 0) {
    console.log(`Misses (${failures.length}):`);
    for (const failure of failures.slice(0, 20)) console.log(`  ${failure}`);
    if (failures.length > 20) console.log(`  ... ${failures.length - 20} more`);
    console.log('');
  }

  const matchPass = primaryMatch !== null && primaryMatch >= MATCH_RATE_MIN;
  const precisionPass = primaryPrecision !== null && primaryPrecision >= RANGE_PRECISION_MIN;
  const falsePositivePass = allTotals.falsePositives <= FALSE_POSITIVES_MAX;

  console.log('Gates');
  console.log(gateLine('match rate, E01-E10', '>= 95.0%', `${pct(primaryMatch)}%`, matchPass));
  console.log(
    gateLine('range precision, E01-E10', '>= 99.0%', `${pct(primaryPrecision)}%`, precisionPass),
  );
  console.log(
    gateLine(
      'false positives, E01-E13',
      '== 0',
      String(allTotals.falsePositives),
      falsePositivePass,
    ),
  );

  const passed = matchPass && precisionPass && falsePositivePass;
  console.log('');
  console.log(`Result: ${passed ? 'PASS' : 'FAIL'}`);
  setExitCode(passed ? 0 : 1);
}

await main().catch((error: unknown) => {
  console.error(`resolve eval failed: ${error instanceof Error ? error.message : String(error)}`);
  setExitCode(1);
});
