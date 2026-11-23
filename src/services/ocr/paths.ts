/**
 * Where the OCR runtime finds its files (M8-01).
 *
 * Everything is derived from `assetBase`, a directory holding the copied
 * runtime flat:
 *
 *   <base>/worker.min.js
 *   <base>/tesseract-core-lstm.wasm.js
 *   <base>/tesseract-core-simd-lstm.wasm.js
 *   <base>/tesseract-core-relaxedsimd-lstm.wasm.js
 *   <base>/<lang>.traineddata.gz
 *
 * tesseract.js treats a `corePath` that does not end in `js` as a directory and
 * appends the core variant its own SIMD probe picks, so all three LSTM builds
 * must be present. The core is a single-file `.wasm.js` build with the binary
 * embedded, which is why one directory is enough.
 *
 * The base must be local. `http(s)`, `data:` and protocol-relative bases are
 * rejected here, not only by convention: a remote base would fetch the worker,
 * core and traineddata at runtime, and offline is a product requirement.
 */

import { OcrError } from './errors';

export interface OcrAssetPaths {
  readonly workerPath: string;
  /** A directory, so tesseract's own SIMD probe selects the variant. */
  readonly corePath: string;
  readonly langPath: string;
  /** The shipped traineddata is gzipped, so the request carries `.gz`. */
  readonly gzip: true;
}

const REMOTE_BASE = /^(?:https?:|ftp:|data:|blob:|\/\/)/i;

export function resolveOcrAssetPaths(assetBase: string): OcrAssetPaths {
  const trimmed = assetBase.trim();
  if (trimmed === '') {
    throw new OcrError('E_OCR_ASSET', 'OCR asset base is empty');
  }
  if (REMOTE_BASE.test(trimmed)) {
    throw new OcrError(
      'E_OCR_ASSET',
      `OCR asset base "${assetBase}" is remote; assets must be served locally`,
    );
  }

  const base = trimmed.replace(/\/+$/, '');
  return {
    workerPath: `${base}/worker.min.js`,
    corePath: base,
    langPath: base,
    gzip: true,
  };
}
