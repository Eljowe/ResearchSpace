/**
 * brief.eval.ts — the recorded-response brief eval (docs/EVALS.md sections 5
 * and 7).
 *
 *   npm run eval:brief          # node tests/evals/brief.eval.ts
 *
 * Replays the committed candidate briefs in `tests/fixtures/llm/brief/`. Each
 * case supplies a synthetic source, its section ids and text, and a candidate
 * brief as either JSON or the raw provider string. The harness calls
 * `validateBriefCandidate` with the section ids and the v4 grounding text
 * (title, abstract and section text, joined by newlines), then compares the
 * acceptance bit and the sorted set of issue codes with the recorded
 * expectation.
 *
 * Accepted briefs are also grounded: a `DocIndex` is built over the section
 * texts and every claim quote is resolved with the same `resolveQuote` the
 * reader uses, so the eval reports how much of a fixture's prose the source can
 * locate. That measurement is informational; the gate is acceptance and code
 * parity.
 *
 * Fixture format: each case has `id`, `note`, `expected`, `source`, `sections`
 * and `candidate`, plus two optional recording fields. `model` is the model the
 * recording came from and `usage` is the provider usage it carried
 * (`inputTokens`, `outputTokens`). The committed cases are synthetic: their
 * `model` and `usage` are representative of a hosted recording, not recorded,
 * and their notes say so. A case with `usage` and a listed model gets a `cost`
 * cell priced from that usage by `estimateBriefCost`, the same helper the reader
 * pane uses, at `PRICING_AS_OF`; so the column and the total turn into real
 * figures the moment real recordings replace these fixtures.
 *
 * Measured: per-case acceptance/codes/coverage/cost, detection accuracy over the
 * cases expected to be rejected, acceptance parity over all cases, mean quote
 * coverage over accepted cases, estimated cost in total, and p50/p95 quote
 * resolution time. Cost is informational. Exit code 0 only when every
 * expectation matches. No network, no LLM calls.
 *
 * Run it by plain Node; the app has no `@types/node` (tsconfig loads only
 * `vite/client`), so Node built-ins and `src/` modules are imported through
 * non-literal specifiers cast to the source types, as in `resolve.eval.ts`.
 */

import { z } from 'zod';
import type { DocIndex, LayoutItem, PageLayout } from '../../src/lib/anchor/types';
import type { Brief } from '../../src/lib/brief/schema';

const FIXTURE_DIR = 'tests/fixtures/llm/brief';

const fixtureSchema = z.object({
  id: z.string().min(1),
  note: z.string(),
  /** The model the recording came from; absent on a fixture without a recording. */
  model: z.string().min(1).optional(),
  /** The provider usage the recording carried. */
  usage: z
    .object({
      inputTokens: z.number().int().nonnegative(),
      outputTokens: z.number().int().nonnegative(),
    })
    .optional(),
  expected: z.object({
    accepted: z.boolean(),
    codes: z.array(z.string()),
  }),
  source: z.object({
    title: z.string(),
    authors: z.array(z.string()),
    year: z.number().int(),
    abstract: z.string(),
  }),
  sections: z.array(z.object({ id: z.string().min(1), text: z.string() })).min(1),
  candidate: z.unknown(),
});

type Fixture = z.infer<typeof fixtureSchema>;
type FixtureSection = Fixture['sections'][number];

interface Coverage {
  resolved: number;
  total: number;
}

interface CaseResult {
  id: string;
  expectedAccepted: boolean;
  gotAccepted: boolean;
  expectedCodes: string[];
  gotCodes: string[];
  coverage: Coverage | null;
  latencies: number[];
}

/** The `cost` cell for one case, and the dollars it contributes to the total. */
interface CostCell {
  /** The pane's cost text, or `-` when the fixture records no usage. */
  cell: string;
  /** Estimated dollars when the model has a list price; null when not counted. */
  usd: number | null;
}

const nodeFsModule = 'node:fs/promises';
const nodeModuleModule = 'node:module';
const docIndexModulePath = '../../src/lib/anchor/docIndex.ts';
const resolveModulePath = '../../src/lib/anchor/resolve.ts';
const validateModulePath = '../../src/lib/brief/validate.ts';
const pricingModulePath = '../../src/lib/brief/pricing.ts';

type DocIndexModule = typeof import('../../src/lib/anchor/docIndex');
type ResolveModule = typeof import('../../src/lib/anchor/resolve');
type ValidateModule = typeof import('../../src/lib/brief/validate');
type PricingModule = typeof import('../../src/lib/brief/pricing');

interface NextResolve {
  (specifier: string, context: unknown): unknown;
}

interface HookHooks {
  resolve(specifier: string, context: unknown, nextResolve: NextResolve): unknown;
}

const { readdir, readFile } = (await import(nodeFsModule)) as {
  readdir: (path: string) => Promise<string[]>;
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

const { buildDocIndex } = (await import(docIndexModulePath)) as DocIndexModule;
const { resolveQuote } = (await import(resolveModulePath)) as ResolveModule;
const { validateBriefCandidate } = (await import(validateModulePath)) as ValidateModule;
const { PRICING_AS_OF, estimateBriefCost } = (await import(pricingModulePath)) as PricingModule;

async function readText(path: string): Promise<string> {
  const bytes = await readFile(path);
  return new TextDecoder().decode(bytes);
}

async function readFixtures(): Promise<Fixture[]> {
  const names = (await readdir(FIXTURE_DIR))
    .filter((name) => name.endsWith('.json'))
    .sort((a, b) => a.localeCompare(b));

  const fixtures: Fixture[] = [];
  for (const name of names) {
    fixtures.push(fixtureSchema.parse(JSON.parse(await readText(`${FIXTURE_DIR}/${name}`))));
  }
  return fixtures;
}

/** One page per section, so `pageAt` follows the fixture's section order. */
function buildGroundingDoc(sections: readonly FixtureSection[]): DocIndex {
  const pages: PageLayout[] = [];
  const items: LayoutItem[] = [];
  let docText = '';

  sections.forEach((section, index) => {
    if (docText.length > 0) docText += '\n';
    const charStart = docText.length;
    docText += section.text;
    const charEnd = docText.length;
    const page = index + 1;

    pages.push({ page, width: 612, height: 792 });
    items.push({
      page,
      x: 0,
      y: 0,
      w: 612,
      h: 12,
      str: '',
      charStart,
      charEnd,
      fontSize: 10,
      bold: false,
    });
  });

  return buildDocIndex({ docText, layout: { pageCount: sections.length, pages, items } });
}

/** Every quote in an accepted brief, in reading order. */
function quoteTexts(brief: Brief): string[] {
  const quotes: string[] = [];
  for (const section of brief.sections) {
    for (const claim of section.claims) {
      for (const quote of claim.quotes) quotes.push(quote.text);
    }
  }
  return quotes;
}

function sortedCodes(codes: readonly string[]): string[] {
  return [...new Set(codes)].sort((a, b) => a.localeCompare(b));
}

function sameCodes(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((code, index) => code === b[index]);
}

function describeCodes(result: CaseResult): string {
  return result.gotCodes.length === 0 ? 'accepted' : result.gotCodes.join(', ');
}

function evaluateFixture(fixture: Fixture): CaseResult {
  const groundingText = [
    fixture.source.title,
    fixture.source.abstract,
    ...fixture.sections.map((section) => section.text),
  ].join('\n');

  const result = validateBriefCandidate(fixture.candidate, {
    sectionIds: fixture.sections.map((section) => section.id),
    groundingText,
  });

  const expectedCodes = sortedCodes(fixture.expected.codes);
  const gotCodes = result.ok ? [] : sortedCodes(result.error.map((error) => error.code));

  if (!result.ok) {
    return {
      id: fixture.id,
      expectedAccepted: fixture.expected.accepted,
      gotAccepted: false,
      expectedCodes,
      gotCodes,
      coverage: null,
      latencies: [],
    };
  }

  const doc = buildGroundingDoc(fixture.sections);
  const quotes = quoteTexts(result.value);
  const latencies: number[] = [];
  let resolved = 0;

  for (const quote of quotes) {
    const started = performance.now();
    const match = resolveQuote(doc, quote);
    latencies.push(performance.now() - started);
    if (match !== null) resolved += 1;
  }

  return {
    id: fixture.id,
    expectedAccepted: fixture.expected.accepted,
    gotAccepted: true,
    expectedCodes,
    gotCodes,
    coverage: { resolved, total: quotes.length },
    latencies,
  };
}

/** Nearest-rank percentile: p95 of 15 values is the 15th, not an interpolation. */
function percentile(values: readonly number[], fraction: number): number {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[rank] ?? 0;
}

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function ratio(hits: number, total: number): string {
  return total === 0 ? '-' : `${hits}/${total} (${pct(hits / total)})`;
}

/**
 * The pane's `formatCostUsd` rules (src/features/reader/briefPaneModel.ts),
 * repeated here because that module imports the provider registry and this eval
 * runs under plain Node. Same output: `< $0.001` under a tenth of a cent,
 * three decimals under a dollar, two with grouping above it, `$0.00` for zero.
 */
function formatCostUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0.00';
  if (usd < 0.001) return '< $0.001';
  if (usd < 1) return `$${usd.toFixed(3)}`;

  const [whole = '0', fraction = '00'] = usd.toFixed(2).split('.');
  return `$${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${fraction}`;
}

/**
 * Price one fixture with the pane's helper: `estimateBriefCost` with no provider
 * (a recorded call has no local or subscription exemption), so the list price of
 * the fixture's `model` decides. The `~` prefix and the non-price labels match
 * `formatCostEstimate` in the pane.
 */
function costFor(fixture: Fixture): CostCell {
  if (fixture.usage === undefined || fixture.model === undefined) return { cell: '-', usd: null };

  const estimate = estimateBriefCost({
    provider: null,
    model: fixture.model,
    usage: fixture.usage,
  });

  switch (estimate.kind) {
    case 'known':
      return { cell: `~${formatCostUsd(estimate.usd)}`, usd: estimate.usd };
    case 'local':
      return { cell: 'free (local)', usd: null };
    case 'subscription':
      return { cell: 'included in subscription', usd: null };
    case 'unknown':
      return { cell: 'price not listed', usd: null };
  }
}

const COLUMN_WIDTHS = [20, 6, 6, 24, 8, 10, 12] as const;
const RIGHT_ALIGNED = new Set([1, 2, 4, 5, 6]);

function tableRow(cells: readonly string[]): string {
  return cells
    .map((cell, index) => {
      const width = COLUMN_WIDTHS[index] ?? 0;
      return RIGHT_ALIGNED.has(index) ? cell.padStart(width) : cell.padEnd(width);
    })
    .join(' ');
}

function caseRow(result: CaseResult, cost: string): string {
  const coverage =
    result.coverage === null ? '-' : `${result.coverage.resolved}/${result.coverage.total}`;
  const latency =
    result.latencies.length === 0
      ? '-'
      : `${percentile(result.latencies, 0.5).toFixed(2)}/${percentile(result.latencies, 0.95).toFixed(2)}`;

  return tableRow([
    result.id,
    result.expectedAccepted ? 'accept' : 'reject',
    result.gotAccepted ? 'accept' : 'reject',
    result.expectedCodes.length === 0 ? '-' : result.expectedCodes.join(','),
    coverage,
    latency,
    cost,
  ]);
}

function setExitCode(code: number): void {
  const host = globalThis as { process?: { exitCode?: number } };
  if (host.process !== undefined) host.process.exitCode = code;
}

async function main(): Promise<void> {
  const fixtures = await readFixtures();
  const results = fixtures.map(evaluateFixture);
  const costs = fixtures.map(costFor);

  console.log(`Brief recorded-response eval - ${results.length} cases from ${FIXTURE_DIR}`);
  console.log('');
  console.log(
    tableRow(['case', 'expect', 'got', 'expected codes', 'coverage', 'p50/p95 ms', 'cost']),
  );
  // The model is named only when it changes, so one recording session repeats no
  // cell and the table stays inside 100 columns.
  let shownModel: string | undefined;
  results.forEach((result, index) => {
    const model = fixtures[index]?.model;
    if (model !== undefined && model !== shownModel) {
      console.log(`model ${model}`);
      shownModel = model;
    }
    console.log(caseRow(result, costs[index]?.cell ?? '-'));
  });
  console.log('');

  let estimatedUsd = 0;
  let pricedCases = 0;
  let withoutUsage = 0;
  let unpriced = 0;
  fixtures.forEach((fixture, index) => {
    const usd = costs[index]?.usd ?? null;
    if (usd !== null) {
      estimatedUsd += usd;
      pricedCases += 1;
    } else if (fixture.usage === undefined) {
      withoutUsage += 1;
    } else {
      unpriced += 1;
    }
  });

  console.log('Cost uses the usage in each fixture; these fixtures are synthetic.');
  console.log(
    `Estimated cost over ${pricedCases} recorded cases: ${formatCostUsd(estimatedUsd)} ` +
      `(pricing as of ${PRICING_AS_OF})`,
  );
  if (withoutUsage > 0) {
    console.log(`${withoutUsage} cases carry no recorded usage, so their cost is not counted.`);
  }
  if (unpriced > 0) {
    console.log(
      `${unpriced} cases use a model without a listed price, so their cost is not counted.`,
    );
  }
  console.log('');

  const rejected = results.filter((result) => !result.expectedAccepted);
  const codeHits = rejected.filter(
    (result) => !result.gotAccepted && sameCodes(result.gotCodes, result.expectedCodes),
  );
  const parityHits = results.filter((result) => result.gotAccepted === result.expectedAccepted);
  const accepted = results.filter((result) => result.gotAccepted && result.coverage !== null);

  let coverageSum = 0;
  let coverageCases = 0;
  let coverageResolved = 0;
  let coverageTotal = 0;
  const latencies: number[] = [];
  for (const result of accepted) {
    const coverage = result.coverage;
    if (coverage === null || coverage.total === 0) continue;
    coverageSum += coverage.resolved / coverage.total;
    coverageCases += 1;
    coverageResolved += coverage.resolved;
    coverageTotal += coverage.total;
    latencies.push(...result.latencies);
  }
  const meanCoverage = coverageCases === 0 ? null : coverageSum / coverageCases;

  console.log('Summary');
  console.log(`  detection accuracy, rejected cases   ${ratio(codeHits.length, rejected.length)}`);
  console.log(`  acceptance parity, all cases         ${ratio(parityHits.length, results.length)}`);
  console.log(
    `  mean quote coverage, accepted cases  ${
      meanCoverage === null ? '-' : pct(meanCoverage)
    } (${coverageResolved}/${coverageTotal} quotes over ${coverageCases} briefs)`,
  );
  console.log(
    `  resolution latency                   p50 ${percentile(latencies, 0.5).toFixed(2)} ms, ` +
      `p95 ${percentile(latencies, 0.95).toFixed(2)} ms over ${latencies.length} quotes`,
  );
  console.log('');

  const mismatches = results.filter(
    (result) =>
      result.gotAccepted !== result.expectedAccepted ||
      !sameCodes(result.gotCodes, result.expectedCodes),
  );
  if (mismatches.length > 0) {
    console.log(`Mismatches (${mismatches.length}):`);
    for (const result of mismatches) {
      const expected = result.expectedAccepted
        ? 'accepted'
        : result.expectedCodes.join(', ') || 'rejected';
      console.log(`  ${result.id}: expected ${expected}, got ${describeCodes(result)}`);
    }
    console.log('');
  }

  const passed = mismatches.length === 0;
  console.log(`Result: ${passed ? 'PASS' : 'FAIL'}`);
  setExitCode(passed ? 0 : 1);
}

await main().catch((error: unknown) => {
  console.error(`brief eval failed: ${error instanceof Error ? error.message : String(error)}`);
  setExitCode(1);
});
