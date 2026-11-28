/**
 * record-metadata.ts — record the Crossref and arXiv responses used by the
 * metadata lookup tests (M1-01).
 *
 * Run from the repository root:
 *
 *   node scripts/record-metadata.ts                     # record anything missing
 *   node scripts/record-metadata.ts --force             # re-record every fixture
 *   node scripts/record-metadata.ts --force=<file>      # re-record one fixture
 *
 * The tests never touch the network: they read the files under
 * `tests/fixtures/http/`. Each payload is normalised before writing so a
 * re-recording produces a small, deterministic diff:
 *
 * - JSON is parsed and pretty-printed, then every non-ASCII code point is
 *   written as a `\uXXXX` escape (Crossref metadata is UTF-8).
 * - XML keeps arXiv's line structure; non-ASCII code points become numeric
 *   character references so the file stays ASCII.
 *
 * Existing files are skipped, so a second run is a no-op. Requires Node 23+
 * for type stripping and global fetch; no npm dependencies.
 */

import { access, mkdir, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';

const FIXTURE_DIR = join('tests', 'fixtures', 'http');
const README_PATH = join(FIXTURE_DIR, 'README.md');

const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Crossref recommends identifying the client; arXiv asks clients to be polite.
 * Both endpoints are public and need no key.
 */
const USER_AGENT = 'researchSpace/0.1.0 (metadata fixture recorder)';

type FixtureKind = 'json' | 'xml';

interface Fixture {
  readonly file: string;
  readonly url: string;
  readonly kind: FixtureKind;
  readonly description: string;
  readonly licence: string;
}

const FIXTURES: readonly Fixture[] = [
  {
    file: 'crossref-10.1371-journal.pmed.0020124.json',
    url: 'https://api.crossref.org/works/10.1371/journal.pmed.0020124',
    kind: 'json',
    description:
      'Crossref work record for DOI 10.1371/journal.pmed.0020124 (Ioannidis, "Why Most Published Research Findings Are False", PLOS Medicine 2(8): e124, 2005).',
    licence:
      'Crossref metadata is CC0 (https://www.crossref.org/documentation/metadata-user-licence/).',
  },
  {
    file: 'crossref-10.1371-journal.pone.0026780.json',
    url: 'https://api.crossref.org/works/10.1371/journal.pone.0026780',
    kind: 'json',
    description: 'Crossref work record for DOI 10.1371/journal.pone.0026780.',
    licence:
      'Crossref metadata is CC0 (https://www.crossref.org/documentation/metadata-user-licence/).',
  },
  {
    file: 'crossref-10.1038-nature14539.json',
    url: 'https://api.crossref.org/works/10.1038/nature14539',
    kind: 'json',
    description:
      'Crossref work record for DOI 10.1038/nature14539 (LeCun, Bengio and Hinton, "Deep learning", Nature 521, 2015).',
    licence:
      'Crossref metadata is CC0 (https://www.crossref.org/documentation/metadata-user-licence/).',
  },
  {
    file: 'arxiv-1706.03762.xml',
    url: 'https://export.arxiv.org/api/query?id_list=1706.03762',
    kind: 'xml',
    description: 'arXiv Atom entry for 1706.03762 ("Attention Is All You Need").',
    licence:
      'arXiv metadata is distributed under the arXiv API terms of use (https://info.arxiv.org/help/api/tou.html); the record is used here as a test fixture.',
  },
  {
    file: 'arxiv-1512.03385.xml',
    url: 'https://export.arxiv.org/api/query?id_list=1512.03385',
    kind: 'xml',
    description:
      'arXiv Atom entry for 1512.03385 ("Deep Residual Learning for Image Recognition").',
    licence:
      'arXiv metadata is distributed under the arXiv API terms of use (https://info.arxiv.org/help/api/tou.html); the record is used here as a test fixture.',
  },
];

const forceAll = process.argv.includes('--force');
const forceFiles = process.argv
  .filter((argument) => argument.startsWith('--force='))
  .map((argument) => argument.slice('--force='.length));

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function escapeNonAsciiJson(text: string): string {
  let escaped = '';
  for (const character of text) {
    const codePoint = character.codePointAt(0);
    if (codePoint === undefined) continue;
    if (codePoint >= 0x20 && codePoint <= 0x7e) {
      escaped += character;
    } else if (codePoint === 0x0a || codePoint === 0x0d || codePoint === 0x09) {
      escaped += character;
    } else if (codePoint > 0xffff) {
      const offset = codePoint - 0x10000;
      const high = 0xd800 + (offset >> 10);
      const low = 0xdc00 + (offset & 0x3ff);
      escaped += `\\u${high.toString(16).padStart(4, '0')}\\u${low.toString(16).padStart(4, '0')}`;
    } else {
      escaped += `\\u${codePoint.toString(16).padStart(4, '0')}`;
    }
  }
  return escaped;
}

function escapeNonAsciiXml(text: string): string {
  let escaped = '';
  for (const character of text) {
    const codePoint = character.codePointAt(0);
    if (codePoint === undefined) continue;
    if ((codePoint >= 0x20 && codePoint <= 0x7e) || codePoint === 0x0a || codePoint === 0x09) {
      escaped += character;
    } else if (codePoint === 0x0d) {
      continue;
    } else {
      escaped += `&#x${codePoint.toString(16).toUpperCase()};`;
    }
  }
  return escaped;
}

function normaliseJson(text: string): string {
  const parsed: unknown = JSON.parse(text);
  return escapeNonAsciiJson(`${JSON.stringify(parsed, null, 2)}\n`);
}

function normaliseXml(text: string): string {
  return `${escapeNonAsciiXml(text.replace(/\r\n/g, '\n').trimEnd())}\n`;
}

async function fetchBody(url: string): Promise<string> {
  const response = await fetch(url, {
    redirect: 'follow',
    headers: { 'user-agent': USER_AGENT, accept: '*/*' },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`${url} -> HTTP ${response.status}`);
  }
  return response.text();
}

function readme(recordedOn: string): string {
  const rows = FIXTURES.map(
    (fixture) =>
      `| \`${fixture.file}\` | <${fixture.url}> | ${fixture.description} | ${fixture.licence} |`,
  ).join('\n');

  return `# Recorded HTTP fixtures

These files are the network responses behind the M1-01 metadata tests. They are
committed so the Rust tests run offline and deterministically.

- Recorded on ${recordedOn} with \`node scripts/record-metadata.ts\`.
- The verifier must not edit them by hand; re-run the script with \`--force\`
  (or \`--force=<file>\`) to refresh a record. A second run without a force
  flag is a no-op.
- Crossref payloads were pretty-printed and escaped to ASCII; arXiv XML keeps
  its original shape and uses numeric character references for non-ASCII text.

| File | Source | What it is | Licence |
|---|---|---|---|
${rows}

Crossref metadata is CC0. arXiv metadata is used under the arXiv API terms of
use: the records are bibliographic metadata, not the papers themselves.
`;
}

async function main(): Promise<number> {
  await mkdir(FIXTURE_DIR, { recursive: true });

  let recorded = 0;
  let skipped = 0;

  for (const fixture of FIXTURES) {
    const target = join(FIXTURE_DIR, fixture.file);
    const force = forceAll || forceFiles.includes(fixture.file);
    if (!force && (await exists(target))) {
      console.log(`skip  ${fixture.file}`);
      skipped += 1;
      continue;
    }

    console.log(`get   ${fixture.url}`);
    const body = await fetchBody(fixture.url);
    const normalised = fixture.kind === 'json' ? normaliseJson(body) : normaliseXml(body);
    await writeFile(target, normalised, 'utf8');
    console.log(`ok    ${fixture.file} (${normalised.length} chars)`);
    recorded += 1;
  }

  if (recorded > 0 || !(await exists(README_PATH))) {
    const recordedOn = new Date().toISOString().slice(0, 10);
    await writeFile(README_PATH, readme(recordedOn), 'utf8');
    console.log(`wrote ${README_PATH}`);
  }

  console.log(`Recorded ${recorded}, skipped ${skipped}, total ${FIXTURES.length}.`);
  return 0;
}

try {
  process.exitCode = await main();
} catch (error: unknown) {
  console.error(`record-metadata failed: ${(error as Error).message}`);
  process.exitCode = 1;
}
