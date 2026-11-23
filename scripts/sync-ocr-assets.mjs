#!/usr/bin/env node
/**
 * sync-ocr-assets.mjs — put the OCR runtime where the webview can fetch it.
 *
 * The engine must run offline, so tesseract.js's worker, its WASM core and the
 * traineddata are copied out of `node_modules` into `public/ocr/`, which Vite
 * serves in dev and copies into `dist/` for the bundle. The directory is
 * gitignored: nothing here is committed, and the copy is reproducible.
 *
 * npm runs this before `npm run dev` and before `npm run build` (the `predev` /
 * `prebuild` hooks), so a fresh clone works after `npm install` with no manual
 * step. `--check` copies nothing and exits non-zero if any file is missing,
 * stale or of an unexpected size; that is the guard used when diagnosing a
 * "recognition fails only in the packaged app" report.
 *
 * The asset list lives in `src/services/ocr/assets.ts` so the tests and the
 * engine share it; Node's type stripping loads it directly.
 */

import { copyFile, mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OCR_ASSETS } from '../src/services/ocr/assets.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const OUT_DIR = join(ROOT, 'public', 'ocr');
const CHECK_ONLY = process.argv.includes('--check');

async function sizeOf(path) {
  try {
    return (await stat(path)).size;
  } catch {
    return null;
  }
}

const problems = [];
let copied = 0;
let totalBytes = 0;

if (!CHECK_ONLY) {
  await mkdir(OUT_DIR, { recursive: true });
}

for (const asset of OCR_ASSETS) {
  totalBytes += asset.bytes;
  const source = join(ROOT, asset.source);
  const target = join(OUT_DIR, asset.name);

  const sourceBytes = await sizeOf(source);
  if (sourceBytes === null) {
    problems.push(`${asset.source} is missing; run npm install (package ${asset.package})`);
    continue;
  }
  if (sourceBytes !== asset.bytes) {
    problems.push(
      `${asset.source} is ${sourceBytes} bytes, expected ${asset.bytes}; ` +
        'the dependency changed, so re-verify the file and update src/services/ocr/assets.ts',
    );
    continue;
  }

  if (CHECK_ONLY) {
    const targetBytes = await sizeOf(target);
    if (targetBytes !== asset.bytes) {
      problems.push(`public/ocr/${asset.name} is missing or stale; run npm run ocr:assets`);
    }
    continue;
  }

  const targetBytes = await sizeOf(target);
  if (targetBytes === asset.bytes) continue;

  await copyFile(source, target);
  copied += 1;
}

if (problems.length > 0) {
  console.error('[ocr-assets] OCR runtime is not usable:');
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}

const mib = (totalBytes / 1024 / 1024).toFixed(1);
if (CHECK_ONLY) {
  console.log(`[ocr-assets] verified ${OCR_ASSETS.length} files (${mib} MiB) in public/ocr`);
} else {
  console.log(
    `[ocr-assets] ${OCR_ASSETS.length} files (${mib} MiB) ready in public/ocr` +
      (copied > 0 ? `, ${copied} copied` : ', already current'),
  );
}
