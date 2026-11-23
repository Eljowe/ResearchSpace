#!/usr/bin/env node
/**
 * sync-pdfjs-assets.mjs — put pdf.js's decoder modules where the webview can fetch them.
 *
 * pdf.js 5 decodes JPX (JPEG 2000), JBIG2 and CCITT-G4 images and ICC colour
 * profiles with modules it fetches at render time from the `wasmUrl` document
 * option; the default is the relative `"wasm"`, which the app does not serve.
 * Nothing in the Vite bundle carries the files, so `node_modules/pdfjs-dist/wasm/`
 * is copied wholesale into `public/pdfjs/wasm/`, which Vite serves in dev and
 * copies into `dist/` for the bundle. The directory is gitignored: nothing here
 * is committed, and the copy is reproducible.
 *
 * npm runs this before `npm run dev` and before `npm run build` (the `predev` /
 * `prebuild` hooks), so a fresh clone works after `npm install` with no manual
 * step. `--check` copies nothing and exits non-zero, naming each missing or
 * stale file; that is the guard used when a page renders blank because the
 * decoders never reached the bundle.
 *
 * `REQUIRED` names the modules pdf.js 5 loads itself; one disappearing means the
 * dependency moved under us and the decoder paths must be re-verified, not
 * silently skipped. Everything else in the directory (the `*_nowasm_fallback.js`
 * files and the licences) travels with them.
 */

import { copyFile, mkdir, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SOURCE_DIR = join(ROOT, 'node_modules', 'pdfjs-dist', 'wasm');
const OUT_DIR = join(ROOT, 'public', 'pdfjs', 'wasm');
const CHECK_ONLY = process.argv.includes('--check');

/** Fetched by pdf.js at render time; a missing one breaks a whole image class. */
const REQUIRED = [
  'openjpeg.wasm',
  'openjpeg_nowasm_fallback.js',
  'jbig2.wasm',
  'jbig2_nowasm_fallback.js',
  'qcms_bg.wasm',
  'quickjs-eval.wasm',
  'quickjs-eval.js',
];

async function sizeOf(path) {
  try {
    return (await stat(path)).size;
  } catch {
    return null;
  }
}

const problems = [];

let entries;
try {
  const all = await readdir(SOURCE_DIR, { withFileTypes: true });
  entries = all
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .sort();
} catch {
  console.error(`[pdfjs-assets] ${SOURCE_DIR} is missing; run npm install`);
  process.exit(1);
}

for (const name of REQUIRED) {
  if (!entries.includes(name)) {
    problems.push(
      `node_modules/pdfjs-dist/wasm/${name} is missing; the pdf.js dependency changed, ` +
        'so re-verify the decoder files and update REQUIRED here',
    );
  }
}

if (problems.length > 0) {
  console.error('[pdfjs-assets] pdf.js decoders are not usable:');
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}

if (!CHECK_ONLY) {
  await mkdir(OUT_DIR, { recursive: true });
}

let copied = 0;
let totalBytes = 0;

for (const name of entries) {
  const source = join(SOURCE_DIR, name);
  const target = join(OUT_DIR, name);

  const sourceBytes = await sizeOf(source);
  if (sourceBytes === null) {
    problems.push(`node_modules/pdfjs-dist/wasm/${name} vanished while copying; run npm install`);
    continue;
  }
  totalBytes += sourceBytes;

  const targetBytes = await sizeOf(target);
  if (CHECK_ONLY) {
    if (targetBytes !== sourceBytes) {
      problems.push(`public/pdfjs/wasm/${name} is missing or stale; run npm run pdfjs:assets`);
    }
    continue;
  }
  if (targetBytes === sourceBytes) continue;

  await copyFile(source, target);
  copied += 1;
}

if (problems.length > 0) {
  console.error('[pdfjs-assets] pdf.js decoders are not usable:');
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}

const mib = (totalBytes / 1024 / 1024).toFixed(1);
const total = `${mib} MiB / ${totalBytes.toLocaleString('en-US')} bytes`;
if (CHECK_ONLY) {
  console.log(`[pdfjs-assets] verified ${entries.length} files (${total}) in public/pdfjs/wasm`);
} else {
  console.log(
    `[pdfjs-assets] ${entries.length} files (${total}) ready in public/pdfjs/wasm` +
      (copied > 0 ? `, ${copied} copied` : ', already current'),
  );
}
