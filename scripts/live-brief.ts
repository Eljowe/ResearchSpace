/**
 * live-brief.ts — run one fixture paper through the real OpenCode Go endpoint.
 *
 *   node scripts/live-brief.ts E01 --model gpt-6-luna [--sections 3]
 *
 * Reads `tests/fixtures/pdfs/<PAPER>.pdf` (run `npm run fixtures:fetch` first),
 * extracts it, detects sections, takes the first N top-level sections, and
 * generates a grounded brief end to end: prompt -> live provider -> validation
 * retry -> anchors -> coverage.
 *
 * Credentials come from the environment, never from arguments or the database:
 * `OPENCODE_BASE_URL` (https chat-completions root) and `OPENCODE_API_KEY`.
 * When either is missing the script exits 2 before reading the PDF or making
 * any network call. The key is sent only in the Authorization header and is
 * never printed, recorded, or attached to an error.
 *
 * The successful exchange (request messages + raw response, base URL host only)
 * is written to `tests/fixtures/llm/opencode/<model>-<paper>.json` so a live
 * run replaces the synthetic replay fixture.
 *
 * Exit codes: 0 brief valid and coverage >= 0.5; 1 otherwise; 2 missing config
 * or bad arguments.
 */

import { readFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerTsResolveHook } from './lib/ts-hook.ts';

registerTsResolveHook();
registerRawImportHook();

/** Coverage at or above this passes the live acceptance check. */
const COVERAGE_PASS = 0.5;
const DEFAULT_SECTION_COUNT = 3;
const PDF_DIR = join('tests', 'fixtures', 'pdfs');
const FIXTURE_DIR = join('tests', 'fixtures', 'llm', 'opencode');

/**
 * `src/services/llm/prompts.ts` imports `prompts/brief.v2.md?raw`, which Vite
 * understands and Node does not. The load hook answers only `?raw` specifiers;
 * every other module goes through Node's own loader.
 */
function registerRawImportHook(): void {
  registerHooks({
    load(url, context, nextLoad) {
      if (url.endsWith('?raw')) {
        const path = fileURLToPath(url.slice(0, -'?raw'.length));
        const text = readFileSync(path, 'utf8');
        return {
          format: 'module',
          shortCircuit: true,
          source: `export default ${JSON.stringify(text)};`,
        };
      }
      return nextLoad(url, context);
    },
  });
}

interface CliOptions {
  paper: string;
  model: string;
  sections: number;
}

class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

const USAGE =
  'usage: node scripts/live-brief.ts <PAPER> --model <id> [--sections N]   e.g. E01 --model gpt-6-luna';

function parseArgs(argv: readonly string[]): CliOptions {
  const positional: string[] = [];
  let model = '';
  let sections = DEFAULT_SECTION_COUNT;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;

    if (arg === '--model') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new UsageError('--model needs a model id');
      }
      model = value;
      index += 1;
      continue;
    }

    if (arg === '--sections') {
      const value = argv[index + 1];
      const parsed = value === undefined ? Number.NaN : Number(value);
      if (!Number.isInteger(parsed) || parsed < 1) {
        throw new UsageError('--sections needs a positive whole number');
      }
      sections = parsed;
      index += 1;
      continue;
    }

    if (arg.startsWith('--')) throw new UsageError(`unknown option ${arg}`);
    positional.push(arg);
  }

  const paper = positional[0];
  if (paper === undefined || paper.length === 0) throw new UsageError('a paper id is required');
  if (model.trim().length === 0) throw new UsageError('--model is required');
  if (positional.length > 1) throw new UsageError(`unexpected argument ${positional[1] ?? ''}`);

  return { paper: paper.replace(/\.pdf$/i, ''), model, sections };
}

function pad(value: string, width: number): string {
  return value.length >= width ? value : value + ' '.repeat(width - value.length);
}

/** Filenames must survive Windows; model ids may carry characters it rejects. */
function fixtureFileName(model: string, paper: string): string {
  return `${model.replace(/[^A-Za-z0-9._-]/g, '_')}-${paper.replace(/[^A-Za-z0-9._-]/g, '_')}.json`;
}

function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return '';
  }
}

interface ClaimRow {
  claim: string;
  kind: string;
  method: string;
  confidence: string;
  page: string;
}

function printClaimTable(rows: readonly ClaimRow[]): void {
  const widths = { claim: 14, kind: 11, method: 16, confidence: 10, page: 6 };
  const header =
    pad('claim', widths.claim) +
    pad('kind', widths.kind) +
    pad('method', widths.method) +
    pad('confidence', widths.confidence) +
    'page';
  console.log(header);
  console.log('-'.repeat(header.length));
  for (const row of rows) {
    console.log(
      pad(row.claim, widths.claim) +
        pad(row.kind, widths.kind) +
        pad(row.method, widths.method) +
        pad(row.confidence, widths.confidence) +
        row.page,
    );
  }
}

async function main(): Promise<number> {
  let options: CliOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(USAGE);
    return 2;
  }

  const baseUrl = (process.env['OPENCODE_BASE_URL'] ?? '').trim();
  const apiKey = process.env['OPENCODE_API_KEY'] ?? '';
  if (baseUrl.length === 0 || apiKey.trim().length === 0) {
    console.error(
      'live-brief needs OPENCODE_BASE_URL (https://...) and OPENCODE_API_KEY in the environment.\n' +
        'Set both and retry; no request was made and no PDF was read.',
    );
    return 2;
  }

  const pdfPath = join(PDF_DIR, `${options.paper}.pdf`);
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await readFile(pdfPath));
  } catch {
    console.error(`cannot read ${pdfPath} (run: npm run fixtures:fetch)`);
    return 1;
  }

  const { createOpenAiCompatibleProvider } =
    await import('../src/services/llm/openai-compatible.ts');
  const { extractPaper } = await import('../src/services/pdf/extract.ts');
  const { buildDocIndex } = await import('../src/lib/anchor/docIndex.ts');
  const { detectSections } = await import('../src/lib/text/sections.ts');
  const { buildPromptSections, generateGroundedBrief } =
    await import('../src/services/brief/generate.ts');
  type Exchange = import('../src/services/llm/openai-compatible.ts').OpenAiExchange;

  const extraction = await extractPaper(bytes);
  const docIndex = buildDocIndex({ docText: extraction.docText, layout: extraction.layout });
  const detected = detectSections({
    items: extraction.layout.items,
    docText: extraction.docText,
    norm: docIndex.norm,
    segments: docIndex.segments,
  });
  const promptSections = buildPromptSections(extraction.docText, detected).slice(
    0,
    options.sections,
  );

  if (promptSections.length === 0) {
    console.error(`${options.paper}: no usable sections were detected; nothing was sent.`);
    return 1;
  }

  const exchanges: Exchange[] = [];
  const provider = createOpenAiCompatibleProvider({
    id: 'opencode',
    label: 'OpenCode Go (OpenAI-compatible)',
    baseUrl,
    model: options.model,
    apiKey,
    onExchange: (exchange) => {
      exchanges.push(exchange);
    },
  });

  const sectionChars = promptSections.reduce(
    (total, section) => total + (section.charEnd - section.charStart),
    0,
  );

  const started = performance.now();
  const result = await generateGroundedBrief({
    sourceId: options.paper,
    docIndex,
    sections: promptSections,
    provider,
    source: { title: options.paper },
    model: options.model,
  });
  const elapsedMs = Math.round(performance.now() - started);

  // Record before reporting so a validation failure still leaves a replayable
  // exchange. The key is never part of an exchange.
  if (exchanges.length > 0) {
    const path = join(FIXTURE_DIR, fixtureFileName(options.model, options.paper));
    await mkdir(FIXTURE_DIR, { recursive: true });
    await writeFile(
      path,
      `${JSON.stringify(
        {
          provider: 'opencode',
          model: options.model,
          paper: options.paper,
          baseUrlHost: hostOf(baseUrl),
          recordedAt: new Date().toISOString(),
          note: 'Recorded from a live OpenCode Go call; the API key is not stored.',
          exchanges,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    console.log(`exchange recorded: ${path}`);
  }

  console.log(`paper: ${options.paper}`);
  console.log(`model: ${options.model}`);
  console.log(
    `sections: ${promptSections.length} (${promptSections
      .map((section) => section.id)
      .join(', ')}), ${sectionChars} chars`,
  );
  console.log(
    `tokens: prompt ${result.usage.inputTokens}, completion ${result.usage.outputTokens}`,
  );
  console.log(`latency: ${elapsedMs} ms`);

  if (result.status !== 'ready') {
    console.log(`validation: FAILED ${result.error.code} - ${result.error.message}`);
    for (const issue of result.error.issues) console.log(`  - ${issue.line}`);
    console.log('coverage: n/a (no valid brief)');
    return 1;
  }

  console.log(`validation: ok after ${result.attempts} attempt(s)`);

  const rows: ClaimRow[] = [];
  for (const section of result.brief.sections) {
    for (const claim of section.claims) {
      const anchors = result.anchors
        .filter((anchor) => anchor.claimId === claim.id)
        .sort((a, b) => a.quoteIndex - b.quoteIndex);
      rows.push({
        claim: claim.id,
        kind: claim.kind,
        method: anchors.length === 0 ? 'missing' : anchors.map((a) => a.method).join('+'),
        confidence:
          anchors.length === 0 ? '-' : Math.min(...anchors.map((a) => a.confidence)).toFixed(2),
        page:
          anchors.length === 0
            ? '-'
            : anchors.map((a) => (a.page === null ? '-' : String(a.page))).join('+'),
      });
    }
  }
  printClaimTable(rows);

  const coverage = result.coverage;
  const percent = Math.round(coverage.coverage * 100);
  console.log(
    `coverage: ${coverage.resolvedClaims}/${coverage.totalClaims} claims resolved (${percent}%); ` +
      `quotes exact ${coverage.exactQuotes}, fuzzy ${coverage.fuzzyQuotes}, orphan ${coverage.orphanQuotes}`,
  );

  if (coverage.coverage < COVERAGE_PASS) {
    console.log(`result: BELOW THRESHOLD (needs >= ${COVERAGE_PASS}); the brief is still valid`);
    return 1;
  }

  console.log(`result: PASS (coverage >= ${COVERAGE_PASS})`);
  return 0;
}

const exitCode = await main().catch((error: unknown) => {
  // Provider errors carry a fixed sentence; the key is never in one.
  const name =
    error instanceof Error && 'code' in error && typeof error.code === 'string'
      ? ` ${error.code}`
      : '';
  console.error(
    `live-brief failed${name}: ${error instanceof Error ? error.message : String(error)}`,
  );
  return 1;
});
// Setting the code and letting Node drain avoids the libuv teardown assertion
// (`UV_HANDLE_CLOSING`) that `process.exit()` can trigger with loader hooks and
// pdf.js handles still unwinding. `extractPaper` already destroys its document.
process.exitCode = exitCode;
