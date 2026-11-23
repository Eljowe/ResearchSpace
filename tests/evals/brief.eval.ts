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
 * Measured: per-case acceptance/codes/coverage, detection accuracy over the
 * cases expected to be rejected, acceptance parity over all cases, mean quote
 * coverage over accepted cases, and p50/p95 quote resolution time. Exit code 0
 * only when every expectation matches. No network, no LLM calls.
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

const nodeFsModule = 'node:fs/promises';
const nodeModuleModule = 'node:module';
const docIndexModulePath = '../../src/lib/anchor/docIndex.ts';
const resolveModulePath = '../../src/lib/anchor/resolve.ts';
const validateModulePath = '../../src/lib/brief/validate.ts';

type DocIndexModule = typeof import('../../src/lib/anchor/docIndex');
type ResolveModule = typeof import('../../src/lib/anchor/resolve');
type ValidateModule = typeof import('../../src/lib/brief/validate');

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

const COLUMN_WIDTHS = [24, 7, 7, 30, 9, 15] as const;
const RIGHT_ALIGNED = new Set([1, 2, 4, 5]);

function tableRow(cells: readonly string[]): string {
  return cells
    .map((cell, index) => {
      const width = COLUMN_WIDTHS[index] ?? 0;
      return RIGHT_ALIGNED.has(index) ? cell.padStart(width) : cell.padEnd(width);
    })
    .join(' ');
}

function caseRow(result: CaseResult): string {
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
  ]);
}

function setExitCode(code: number): void {
  const host = globalThis as { process?: { exitCode?: number } };
  if (host.process !== undefined) host.process.exitCode = code;
}

async function main(): Promise<void> {
  const fixtures = await readFixtures();
  const results = fixtures.map(evaluateFixture);

  console.log(`Brief recorded-response eval - ${results.length} cases from ${FIXTURE_DIR}`);
  console.log('');
  console.log(tableRow(['case', 'expect', 'got', 'expected codes', 'coverage', 'p50/p95 ms']));
  for (const result of results) console.log(caseRow(result));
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
