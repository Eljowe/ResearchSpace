/**
 * The OCR runtime must never be fetched (M8-01).
 *
 * Offline recognition depends on three explicit paths overriding tesseract's
 * jsdelivr defaults. These tests pin the path derivation and prove the copied
 * asset list still covers every file tesseract's SIMD probe can select for the
 * LSTM-only model, so a dropped variant fails here instead of 404ing only on
 * machines with relaxed SIMD.
 */

import { describe, expect, it } from 'vitest';
import { OCR_ASSETS, OCR_CORE_FILES, OCR_WORKER_FILE } from '../../../../src/services/ocr/assets';
import { OcrError } from '../../../../src/services/ocr/errors';
import { resolveOcrAssetPaths } from '../../../../src/services/ocr/paths';

describe('OCR asset paths', () => {
  it('derives every runtime path from one local base', () => {
    expect(resolveOcrAssetPaths('/ocr/')).toEqual({
      workerPath: '/ocr/worker.min.js',
      corePath: '/ocr',
      langPath: '/ocr',
      gzip: true,
    });
    expect(resolveOcrAssetPaths('/nested/ocr')).toEqual({
      workerPath: '/nested/ocr/worker.min.js',
      corePath: '/nested/ocr',
      langPath: '/nested/ocr',
      gzip: true,
    });
    expect(resolveOcrAssetPaths('node_modules/@tesseract.js-data/eng/4.0.0_best_int')).toEqual({
      workerPath: 'node_modules/@tesseract.js-data/eng/4.0.0_best_int/worker.min.js',
      corePath: 'node_modules/@tesseract.js-data/eng/4.0.0_best_int',
      langPath: 'node_modules/@tesseract.js-data/eng/4.0.0_best_int',
      gzip: true,
    });
  });

  it('rejects remote bases rather than silently downloading', () => {
    const remote = [
      'https://cdn.jsdelivr.net/npm/tesseract.js@7/dist',
      'http://localhost:5173/ocr',
      '//cdn.jsdelivr.net/npm/tesseract.js-core',
      'data:application/octet-stream;base64,AA==',
      '',
    ];
    for (const base of remote) {
      expect(() => resolveOcrAssetPaths(base), base).toThrow(OcrError);
    }
  });

  it('copies every core variant the LSTM-only loader can select', () => {
    const names = OCR_ASSETS.map((asset) => asset.name);
    expect(names).toContain(OCR_WORKER_FILE);
    expect(names).toContain('eng.traineddata.gz');
    for (const core of OCR_CORE_FILES) {
      expect(names).toContain(core);
    }
    // The loader picks by capability: relaxed SIMD, SIMD, then plain wasm.
    expect([...OCR_CORE_FILES]).toEqual([
      'tesseract-core-relaxedsimd-lstm.wasm.js',
      'tesseract-core-simd-lstm.wasm.js',
      'tesseract-core-lstm.wasm.js',
    ]);
  });

  it('reads every asset from node_modules, never the network', () => {
    for (const asset of OCR_ASSETS) {
      expect(asset.source.startsWith('node_modules/'), asset.name).toBe(true);
      expect(asset.source).not.toMatch(/^[a-z]+:\/\//i);
      expect(asset.bytes).toBeGreaterThan(0);
    }
    // A stale size list is caught by `npm run ocr:assets:check`.
    expect(OCR_ASSETS.length).toBe(5);
  });
});
