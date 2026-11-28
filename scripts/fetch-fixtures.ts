/**
 * fetch-fixtures.ts — download the M0.5 anchor-evaluation corpus.
 *
 * Run from the repository root:
 *
 *   npm run fixtures:fetch          # node scripts/fetch-fixtures.ts
 *
 * Requires Node 23+ (type stripping, global fetch) and no npm dependencies.
 * PDFs are written to `tests/fixtures/pdfs/<id>.pdf` (gitignored, one file per
 * paper, named after the manifest id). The committed manifest
 * `tests/fixtures/manifest.json` records url, sha256, bytes and metadata; it is
 * an array of entries sorted by id, ASCII only, with `pages: null` until the
 * extraction task fills it.
 *
 * Corpus definition: `docs/EVALS.md` section 1 fixes E01–E10 (nine arXiv
 * preprints plus one PLOS Medicine article). `TASKS.md` M0.5-03 additionally
 * requires three or more non-arXiv papers from three or more producers, which
 * that table does not contain, so E11–E13 add one Frontiers, one MDPI and one
 * eLife paper and are marked `"tier": "extra"`. Drop them and the entry `note`
 * if EVALS.md is amended to name them.
 *
 * Every download is validated: HTTP 200, `%PDF-` within the first 1024 bytes,
 * 200 KB..25 MB. Anything else (an HTML landing page, a 403) falls through to
 * the next URL for that paper. A paper that cannot be fetched is reported and
 * left out of the manifest. Re-running is idempotent: a file whose bytes match
 * the recorded sha256 is not downloaded again, and the manifest stays
 * byte-identical apart from genuinely new entries.
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const FIXTURE_DIR = join('tests', 'fixtures');
const PDF_DIR = join(FIXTURE_DIR, 'pdfs');
const MANIFEST_PATH = join(FIXTURE_DIR, 'manifest.json');

const MIN_BYTES = 200 * 1024;
const MAX_BYTES = 25 * 1024 * 1024;
const SIZE_EXCEPTIONS = 1;

const MIN_PAPERS = 7;
const MIN_PRODUCERS = 3;
const MIN_NON_ARXIV = 3;

const REQUEST_TIMEOUT_MS = 120_000;
const RETRY_DELAY_MS = 1_500;

// Producer sites answer plain scripted clients with 403 or an HTML
// interstitial; a current desktop browser UA is what keeps the open-access PDF
// endpoints serving the real file.
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

type Producer = 'arxiv' | 'plos' | 'frontiers' | 'mdpi' | 'elife';

type Tier = 'default' | 'slow' | 'extra';

interface Candidate {
  readonly id: string;
  readonly title: string;
  readonly authors: string;
  readonly year: number;
  readonly venue: string;
  readonly producer: Producer;
  readonly tier: Tier;
  readonly license: string;
  /** Primary URL first, then fallbacks for the same paper. */
  readonly urls: readonly string[];
  readonly note?: string;
}

interface ManifestEntry {
  id: string;
  title: string;
  authors: string;
  year: number;
  venue: string;
  producer: Producer;
  url: string;
  sha256: string;
  bytes: number;
  pages: number | null;
  license: string;
  tier: Tier;
  downloadedAt: string;
  note?: string;
}

interface Outcome {
  readonly candidate: Candidate;
  readonly status: 'fetch' | 'skip';
  readonly entry: ManifestEntry;
}

interface Failure {
  readonly id: string;
  readonly reasons: readonly string[];
}

const ARXIV_FALLBACK = (id: string): string => `https://export.arxiv.org/pdf/${id}`;

function arxivCandidate(entry: {
  id: string;
  arxivId: string;
  title: string;
  authors: string;
  year: number;
  venue: string;
  tier?: Tier;
}): Candidate {
  return {
    id: entry.id,
    title: entry.title,
    authors: entry.authors,
    year: entry.year,
    venue: entry.venue,
    producer: 'arxiv',
    tier: entry.tier ?? 'default',
    license: 'arXiv non-exclusive',
    urls: [`https://arxiv.org/pdf/${entry.arxivId}`, ARXIV_FALLBACK(entry.arxivId)],
  };
}

const EXTRA_NOTE =
  'Added by M0.5-03 for non-arXiv producer coverage; not among the ten papers in docs/EVALS.md section 1.';

/**
 * The corpus. E01–E10 follow `docs/EVALS.md` section 1 exactly (ids, papers,
 * order). E11–E13 are the producer-diversity extras described in the header.
 *
 * Rejected candidates, kept here so nobody retries them blindly:
 * - PMC: `pmc.ncbi.nlm.nih.gov` answers PDF requests with a 1817-byte
 *   "Preparing to download" HTML page, and `europepmc.org/...?pdf=render` with a
 *   Cloudflare challenge (403). Not usable without a browser session.
 * - eLife 60467 (COVID drug repurposing): the CDN PDF is 123 MB, five times the
 *   size cap; 43002 is the same producer at 3.4 MB.
 * - brief's arXiv:2010.11929 (ViT): not in the EVALS.md set, so it is omitted
 *   rather than added to the eleven-plus-extra corpus.
 */
const CANDIDATES: readonly Candidate[] = [
  arxivCandidate({
    id: 'E01',
    arxivId: '1706.03762',
    title: 'Attention Is All You Need',
    authors: 'Vaswani et al.',
    year: 2017,
    venue: 'NeurIPS 2017',
  }),
  arxivCandidate({
    id: 'E02',
    arxivId: '1810.04805',
    title: 'BERT: Pre-training of Deep Bidirectional Transformers for Language Understanding',
    authors: 'Devlin et al.',
    year: 2019,
    venue: 'NAACL-HLT 2019',
  }),
  arxivCandidate({
    id: 'E03',
    arxivId: '1512.03385',
    title: 'Deep Residual Learning for Image Recognition',
    authors: 'He et al.',
    year: 2016,
    venue: 'CVPR 2016',
  }),
  arxivCandidate({
    id: 'E04',
    arxivId: '1406.2661',
    title: 'Generative Adversarial Nets',
    authors: 'Goodfellow et al.',
    year: 2014,
    venue: 'NeurIPS 2014',
  }),
  {
    id: 'E05',
    title: 'Why Most Published Research Findings Are False',
    authors: 'Ioannidis',
    year: 2005,
    venue: 'PLOS Medicine 2(8): e124',
    producer: 'plos',
    tier: 'default',
    license: 'CC-BY-4.0',
    urls: [
      'https://journals.plos.org/plosmedicine/article/file?id=10.1371/journal.pmed.0020124&type=printable',
      'https://journals.plos.org/plosmedicine/article/file?id=info:doi/10.1371/journal.pmed.0020124&type=printable',
    ],
  },
  arxivCandidate({
    id: 'E06',
    arxivId: '1606.05250',
    title: 'SQuAD: 100,000+ Questions for Machine Comprehension of Text',
    authors: 'Rajpurkar et al.',
    year: 2016,
    venue: 'EMNLP 2016',
  }),
  arxivCandidate({
    id: 'E07',
    arxivId: '1405.3531',
    title: 'GloVe: Global Vectors for Word Representation',
    authors: 'Pennington et al.',
    year: 2014,
    venue: 'EMNLP 2014',
  }),
  arxivCandidate({
    id: 'E08',
    arxivId: '2005.14165',
    title: 'Language Models are Few-Shot Learners',
    authors: 'Brown et al.',
    year: 2020,
    venue: 'NeurIPS 2020',
    tier: 'slow',
  }),
  arxivCandidate({
    id: 'E09',
    arxivId: '1312.6114',
    title: 'Auto-Encoding Variational Bayes',
    authors: 'Kingma and Welling',
    year: 2014,
    venue: 'ICLR 2014',
  }),
  arxivCandidate({
    id: 'E10',
    arxivId: '1301.3781',
    title: 'Efficient Estimation of Word Representations in Vector Space',
    authors: 'Mikolov et al.',
    year: 2013,
    venue: 'ICLR Workshop 2013',
  }),
  {
    id: 'E11',
    title: 'Neural Elements for Predictive Coding',
    authors: 'Shipp',
    year: 2016,
    venue: 'Frontiers in Psychology 7:1792',
    producer: 'frontiers',
    tier: 'extra',
    license: 'CC-BY-4.0',
    urls: [
      'https://www.frontiersin.org/journals/psychology/articles/10.3389/fpsyg.2016.01792/pdf',
      'https://www.frontiersin.org/articles/10.3389/fpsyg.2016.01792/pdf',
    ],
    note: EXTRA_NOTE,
  },
  {
    id: 'E12',
    title: 'Sensor and Sensor Fusion Technology in Autonomous Vehicles: A Review',
    authors: 'Yeong et al.',
    year: 2021,
    venue: 'Sensors 21(6): 2140',
    producer: 'mdpi',
    tier: 'extra',
    license: 'CC-BY-4.0',
    urls: [
      'https://www.mdpi.com/1424-8220/21/6/2140/pdf',
      'https://mdpi-res.com/d_attachment/sensors/sensors-21-02140/article_deploy/sensors-21-02140.pdf',
    ],
    note: EXTRA_NOTE,
  },
  {
    id: 'E13',
    title: 'Proteotoxicity from aberrant ribosome biogenesis compromises cell fitness',
    authors: 'Tye et al.',
    year: 2019,
    venue: 'eLife 8: e43002',
    producer: 'elife',
    tier: 'extra',
    license: 'CC-BY-4.0',
    urls: [
      'https://cdn.elifesciences.org/articles/43002/elife-43002-v1.pdf',
      'https://cdn.elifesciences.org/articles/43002/elife-43002-v2.pdf',
    ],
    note: EXTRA_NOTE,
  },
];

const TYPOGRAPHY: readonly (readonly [RegExp, string])[] = [
  [/\u2018|\u2019/g, "'"],
  [/\u201c|\u201d/g, '"'],
  [/\u2013/g, '-'],
  [/\u2014/g, '--'],
  [/\u2026/g, '...'],
  [/\u00a0/g, ' '],
];

/** Manifest must stay ASCII; fold the usual typographic characters, then fail loud. */
function asciiOnly(value: string, field: string): string {
  let folded = value;
  for (const [pattern, replacement] of TYPOGRAPHY) {
    folded = folded.replace(pattern, replacement);
  }
  const offending = new Set([...folded].filter((char) => !/[\x20-\x7e\n]/.test(char)));
  if (offending.size > 0) {
    const shown = [...offending].map(
      (char) => `U+${char.codePointAt(0)?.toString(16).padStart(4, '0')}`,
    );
    throw new Error(`Non-ASCII characters in ${field}: ${shown.join(', ')}`);
  }
  return folded;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function isPdf(bytes: Uint8Array): boolean {
  return Buffer.from(bytes.subarray(0, 1024)).toString('latin1').includes('%PDF-');
}

function formatBytes(bytes: number): string {
  return bytes.toLocaleString('en-US');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readLocalPdf(path: string): Promise<Uint8Array | null> {
  try {
    return await readFile(path);
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

async function loadManifest(): Promise<ManifestEntry[]> {
  try {
    const raw = await readFile(MANIFEST_PATH, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      throw new Error('manifest.json must contain a JSON array');
    }
    return parsed as ManifestEntry[];
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') {
      return [];
    }
    throw error;
  }
}

type Download =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly reason: string };

async function downloadOnce(url: string): Promise<Download> {
  let response: Response;
  try {
    response = await fetch(url, {
      redirect: 'follow',
      headers: { 'user-agent': USER_AGENT, accept: 'application/pdf,*/*' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    return { ok: false, reason: `request failed: ${(error as Error).message}` };
  }

  if (!response.ok) {
    const contentType = response.headers.get('content-type') ?? 'unknown';
    return { ok: false, reason: `HTTP ${response.status} (${contentType})` };
  }

  const bytes = new Uint8Array(await response.arrayBuffer());
  return { ok: true, bytes };
}

/** Fetch one URL, retried once on a network error, a 429 or a 5xx response. */
async function download(url: string): Promise<Download> {
  const first = await downloadOnce(url);
  if (first.ok) {
    return first;
  }
  const retryable =
    first.reason.includes('request failed') || /HTTP (429|5\d\d)/.test(first.reason);
  if (!retryable) {
    return first;
  }
  console.log(`      retrying after ${RETRY_DELAY_MS} ms (${first.reason})`);
  await sleep(RETRY_DELAY_MS);
  return downloadOnce(url);
}

function checkBytes(bytes: Uint8Array): string | null {
  if (!isPdf(bytes)) {
    const head = Buffer.from(bytes.subarray(0, 120)).toString('utf8').replace(/\s+/g, ' ').trim();
    return `not a PDF (${formatBytes(bytes.byteLength)} B, starts ${JSON.stringify(head.slice(0, 60))})`;
  }
  if (bytes.byteLength < MIN_BYTES) {
    return `too small (${formatBytes(bytes.byteLength)} B < ${formatBytes(MIN_BYTES)} B)`;
  }
  if (bytes.byteLength > MAX_BYTES) {
    return `too large (${formatBytes(bytes.byteLength)} B > ${formatBytes(MAX_BYTES)} B)`;
  }
  return null;
}

async function fetchCandidate(
  candidate: Candidate,
  previous: ManifestEntry | undefined,
  sizeExceptionsUsed: { count: number },
): Promise<Outcome | Failure> {
  const target = join(PDF_DIR, `${candidate.id}.pdf`);
  const onDisk = await readLocalPdf(target);

  if (
    onDisk !== null &&
    previous !== undefined &&
    isPdf(onDisk) &&
    sha256Hex(onDisk) === previous.sha256
  ) {
    console.log(
      `${candidate.id}  skip  sha256 matches manifest (${formatBytes(onDisk.byteLength)} B)`,
    );
    return { candidate, status: 'skip', entry: previous };
  }

  const reasons: string[] = [];
  for (const url of candidate.urls) {
    console.log(`${candidate.id}  get   ${url}`);
    const result = await download(url);
    if (!result.ok) {
      reasons.push(`${url} -> ${result.reason}`);
      continue;
    }

    const check = checkBytes(result.bytes);
    let problem: string | null = check;
    let sizeExceptionNote: string | undefined;
    if (
      check !== null &&
      check.startsWith('too large') &&
      sizeExceptionsUsed.count < SIZE_EXCEPTIONS
    ) {
      sizeExceptionsUsed.count += 1;
      problem = null;
      sizeExceptionNote =
        `Size exception: ${formatBytes(result.bytes.byteLength)} B accepted over the ` +
        `${formatBytes(MAX_BYTES)} B cap.`;
      console.log('      accepted over the size cap as the one allowed exception');
    }
    if (problem !== null) {
      reasons.push(`${url} -> ${problem}`);
      continue;
    }

    await writeFile(target, result.bytes);
    const sha256 = sha256Hex(result.bytes);
    const notes = [candidate.note, sizeExceptionNote].filter(
      (note): note is string => note !== undefined,
    );
    const entry: ManifestEntry = {
      id: candidate.id,
      title: asciiOnly(candidate.title, `${candidate.id}.title`),
      authors: asciiOnly(candidate.authors, `${candidate.id}.authors`),
      year: candidate.year,
      venue: asciiOnly(candidate.venue, `${candidate.id}.venue`),
      producer: candidate.producer,
      url,
      sha256,
      bytes: result.bytes.byteLength,
      pages: null,
      license: asciiOnly(candidate.license, `${candidate.id}.license`),
      tier: candidate.tier,
      // Reuse the recorded timestamp when the bytes are unchanged, so a fresh
      // clone that re-downloads the corpus does not churn the committed manifest.
      downloadedAt:
        previous !== undefined && previous.sha256 === sha256
          ? previous.downloadedAt
          : new Date().toISOString(),
      ...(notes.length === 0 ? {} : { note: asciiOnly(notes.join(' '), `${candidate.id}.note`) }),
    };
    console.log(
      `${candidate.id}  ok    ${formatBytes(entry.bytes)} B  sha256 ${entry.sha256.slice(0, 12)}...  ${target}`,
    );
    return { candidate, status: 'fetch', entry };
  }

  return { id: candidate.id, reasons };
}

function isFailure(value: Outcome | Failure): value is Failure {
  return 'reasons' in value;
}

async function writeManifest(entries: readonly ManifestEntry[]): Promise<void> {
  const sorted = [...entries].sort((left, right) => left.id.localeCompare(right.id));
  const serialised = `${JSON.stringify(sorted, null, 2)}\n`;
  asciiOnly(serialised, 'manifest.json');
  await writeFile(MANIFEST_PATH, serialised, 'utf8');
}

/** Re-read every file named by the manifest and assert it is still a PDF. */
async function verifyManifest(entries: readonly ManifestEntry[]): Promise<string[]> {
  const problems: string[] = [];
  for (const entry of entries) {
    const bytes = await readLocalPdf(join(PDF_DIR, `${entry.id}.pdf`));
    if (bytes === null) {
      problems.push(`${entry.id}: file missing`);
      continue;
    }
    if (!isPdf(bytes)) {
      problems.push(`${entry.id}: no %PDF- header`);
    }
    if (bytes.byteLength !== entry.bytes) {
      problems.push(`${entry.id}: ${bytes.byteLength} B on disk but ${entry.bytes} B in manifest`);
    }
    if (sha256Hex(bytes) !== entry.sha256) {
      problems.push(`${entry.id}: sha256 differs from manifest`);
    }
  }
  return problems;
}

function printTable(outcomes: readonly Outcome[]): void {
  const [idHeader, statusHeader, producerHeader, bytesHeader, titleHeader] = [
    'id',
    'status',
    'producer',
    'bytes',
    'title',
  ];
  console.log('');
  console.log(
    `${idHeader.padEnd(4)}  ${statusHeader.padEnd(6)}  ${producerHeader.padEnd(9)}  ${bytesHeader.padStart(11)}  ${titleHeader}`,
  );
  for (const { candidate, status, entry } of outcomes) {
    console.log(
      `${candidate.id.padEnd(4)}  ${status.padEnd(6)}  ${candidate.producer.padEnd(9)}  ` +
        `${formatBytes(entry.bytes).padStart(11)}  ${candidate.title}`,
    );
  }
}

async function main(): Promise<number> {
  await mkdir(PDF_DIR, { recursive: true });

  const previousEntries = await loadManifest();
  const previousById = new Map(previousEntries.map((entry) => [entry.id, entry]));
  const sizeExceptionsUsed = { count: 0 };

  const outcomes: Outcome[] = [];
  const failures: Failure[] = [];

  for (const candidate of CANDIDATES) {
    const result = await fetchCandidate(
      candidate,
      previousById.get(candidate.id),
      sizeExceptionsUsed,
    );
    if (isFailure(result)) {
      failures.push(result);
      console.log(`${candidate.id}  FAIL`);
      for (const reason of result.reasons) {
        console.log(`      ${reason}`);
      }
      continue;
    }
    outcomes.push(result);
  }

  const entries = outcomes.map((outcome) => outcome.entry);
  await writeManifest(entries);

  const problems = await verifyManifest(entries);
  for (const problem of problems) {
    console.log(`manifest check FAILED: ${problem}`);
  }

  printTable(outcomes);

  const producers = new Set(entries.map((entry) => entry.producer));
  const nonArxiv = entries.filter((entry) => entry.producer !== 'arxiv');
  const skipped = outcomes.filter((outcome) => outcome.status === 'skip').length;
  const fetched = outcomes.length - skipped;

  console.log('');
  console.log(
    `Downloaded ${fetched}, skipped ${skipped} (hash match), failed ${failures.length}, of ${CANDIDATES.length} candidates.`,
  );
  console.log(
    `Corpus: ${entries.length} papers (need >= ${MIN_PAPERS}), ${producers.size} producers ` +
      `(need >= ${MIN_PRODUCERS}), ${nonArxiv.length} non-arXiv (need >= ${MIN_NON_ARXIV}).`,
  );
  if (sizeExceptionsUsed.count > 0) {
    console.log(`Size exceptions used: ${sizeExceptionsUsed.count}/${SIZE_EXCEPTIONS}.`);
  }
  if (failures.length > 0) {
    console.log(`Failed: ${failures.map((failure) => failure.id).join(' ')}`);
  }
  console.log(`Manifest: ${MANIFEST_PATH}`);

  const shortfalls: string[] = [];
  if (problems.length > 0) {
    shortfalls.push(`${problems.length} manifest self-check failure(s)`);
  }
  if (entries.length < MIN_PAPERS) {
    shortfalls.push(`only ${entries.length} papers`);
  }
  if (producers.size < MIN_PRODUCERS) {
    shortfalls.push(`only ${producers.size} producers`);
  }
  if (nonArxiv.length < MIN_NON_ARXIV) {
    shortfalls.push(`only ${nonArxiv.length} non-arXiv papers`);
  }
  if (shortfalls.length > 0) {
    console.log(`INCOMPLETE: ${shortfalls.join('; ')}.`);
    return 1;
  }
  return 0;
}

const exitCode = await main().catch((error: unknown) => {
  console.error(`fixtures:fetch failed: ${(error as Error).message}`);
  return 1;
});
process.exit(exitCode);
