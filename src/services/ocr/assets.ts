/**
 * The OCR runtime files copied out of `node_modules` (M8-01).
 *
 * `scripts/sync-ocr-assets.mjs` copies each `source` to `public/ocr/<name>`
 * (gitignored) before `npm run dev` and `npm run build`, and re-checks the byte
 * sizes in `--check` mode. This list is the single source of truth: the script,
 * the tests and the engine's worker file name all read it, so adding a language
 * means adding its `<code>.traineddata.gz` entry here and passing the code in
 * `langs` — data, not code.
 *
 * Sizes are the pinned package contents; a mismatch means the dependency moved
 * under us and the copy must be re-verified, not silently accepted.
 */

export interface OcrAsset {
  /** File name under `public/ocr/`. */
  readonly name: string;
  /** Repository-relative path inside `node_modules`. */
  readonly source: string;
  /** Owning package, for the error message when the source is missing. */
  readonly package: string;
  readonly bytes: number;
}

export const OCR_WORKER_FILE = 'worker.min.js';

/**
 * tesseract.js-core builds its LSTM-only loader may select, in the order of its
 * own SIMD probe. All three are single-file `.wasm.js` builds, so the wasm is
 * embedded and no second file has to sit beside them.
 */
export const OCR_CORE_FILES = [
  'tesseract-core-relaxedsimd-lstm.wasm.js',
  'tesseract-core-simd-lstm.wasm.js',
  'tesseract-core-lstm.wasm.js',
] as const;

export const OCR_ASSETS: readonly OcrAsset[] = [
  {
    name: OCR_WORKER_FILE,
    source: 'node_modules/tesseract.js/dist/worker.min.js',
    package: 'tesseract.js',
    bytes: 111307,
  },
  {
    name: OCR_CORE_FILES[0],
    source: 'node_modules/tesseract.js-core/tesseract-core-relaxedsimd-lstm.wasm.js',
    package: 'tesseract.js-core',
    bytes: 3905767,
  },
  {
    name: OCR_CORE_FILES[1],
    source: 'node_modules/tesseract.js-core/tesseract-core-simd-lstm.wasm.js',
    package: 'tesseract.js-core',
    bytes: 3899472,
  },
  {
    name: OCR_CORE_FILES[2],
    source: 'node_modules/tesseract.js-core/tesseract-core-lstm.wasm.js',
    package: 'tesseract.js-core',
    bytes: 3896484,
  },
  {
    name: 'eng.traineddata.gz',
    source: 'node_modules/@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz',
    package: '@tesseract.js-data/eng',
    bytes: 2952873,
  },
];
