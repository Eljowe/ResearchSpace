/**
 * extract-fixture.ts — run one corpus PDF through extraction and print the shape
 * of what came out. A producer-eye-check helper, nothing more.
 *
 *   node scripts/extract-fixture.ts E01
 *
 * The id names `tests/fixtures/pdfs/<id>.pdf`; run `npm run fixtures:fetch`
 * first. Prints page count, item count, `docText` length, elapsed time and the
 * first 200 characters of the text layer, so a strange producer shows up as
 * missing items, a short `docText` or garbage before it reaches the evals.
 *
 * Node executes this file directly (type stripping, Node 23.6+), but it does not
 * add file extensions to relative imports, while `src/` imports are
 * extensionless for the bundler. `scripts/lib/ts-hook.ts` installs the resolve
 * hook for that; it is shared with `scripts/generate-labels.ts`.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { registerTsResolveHook } from './lib/ts-hook.ts';

registerTsResolveHook();

const PDF_DIR = join('tests', 'fixtures', 'pdfs');

function usage(): void {
  console.error('usage: node scripts/extract-fixture.ts <id>   e.g. E01');
}

async function main(): Promise<number> {
  const id = process.argv[2];
  if (id === undefined || id.length === 0) {
    usage();
    return 1;
  }

  const { extractPaper } = await import('../src/services/pdf/extract.ts');
  const path = join(PDF_DIR, `${id}.pdf`);

  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await readFile(path));
  } catch {
    console.error(`cannot read ${path} (run: npm run fixtures:fetch)`);
    return 1;
  }

  const started = performance.now();
  const result = await extractPaper(bytes);
  const elapsedMs = Math.round(performance.now() - started);

  console.log(
    `${id}: ${result.layout.pageCount} pages, ${result.layout.items.length} items, ` +
      `docText ${result.docText.length} chars, ${elapsedMs} ms`,
  );
  console.log(`extractor: ${result.extractorVersion}`);

  const perPage = new Map<number, number>();
  for (const item of result.layout.items) {
    perPage.set(item.page, (perPage.get(item.page) ?? 0) + 1);
  }
  const counts = [...perPage.values()];
  const silent = result.layout.pages.filter((page) => (perPage.get(page.page) ?? 0) === 0);
  console.log(
    counts.length === 0
      ? 'items per page: none'
      : `items per page: min ${Math.min(...counts)}, max ${Math.max(...counts)}, ` +
          `${silent.length} page(s) with no items`,
  );

  for (const warning of result.warnings) {
    console.log(`warning: ${warning}`);
  }

  console.log('first 200 chars:');
  console.log(result.docText.slice(0, 200));
  return 0;
}

const exitCode = await main().catch((error: unknown) => {
  console.error(
    `extract-fixture failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  return 1;
});
process.exit(exitCode);
