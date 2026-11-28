import { expect, test } from '@playwright/test';

/**
 * The OCR engine in a real browser tab (M8-01, BL-OCR).
 *
 * The unit test runs tesseract.js in Node; this one proves the browser branch:
 * the engine imports tesseract's worker from `public/ocr/`, receives a canvas
 * bitmap and returns text. It is the shortest reproducer for the packaged-app
 * failure BL-OCR fixed, where tesseract's worker was nested inside a worker.
 *
 * `public/ocr/` is gitignored and filled by `npm run ocr:assets` (run by
 * `predev` and `prebuild`), so the spec names that prerequisite instead of
 * failing on a 404.
 */

const OCR_ENGINE_MODULE = '/src/services/ocr/engine.ts';

interface OcrEngine {
  recognizePage(bitmap: {
    width: number;
    height: number;
    rgba: Uint8ClampedArray;
  }): Promise<{ text: string; confidence: number }>;
  dispose(): void;
}

test('createOcrEngine recognises large canvas text in the browser', async ({ page }) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await page.goto('/#/library');

  const result = await page.evaluate(async (modulePath) => {
    const assetCheck = await fetch('/ocr/worker.min.js');
    if (!assetCheck.ok) {
      throw new Error(
        `the OCR runtime is missing (${assetCheck.status} for /ocr/worker.min.js); run npm run ocr:assets`,
      );
    }

    // A variable path keeps Vite from bundling the module into the spec; the
    // app itself imports this module from the same dev server.
    const loaded = (await import(/* @vite-ignore */ modulePath)) as {
      createOcrEngine: (options: { langs?: readonly string[]; assetBase?: string }) => OcrEngine;
    };
    if (typeof loaded.createOcrEngine !== 'function') {
      throw new Error('the OCR engine module did not export createOcrEngine');
    }

    const canvas = document.createElement('canvas');
    canvas.width = 900;
    canvas.height = 260;
    const context = canvas.getContext('2d');
    if (context === null) throw new Error('no 2D context on the OCR canvas');
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = '#000000';
    context.font = 'bold 96px sans-serif';
    context.textBaseline = 'top';
    context.fillText('OCR PROOF', 24, 76);

    const engine = loaded.createOcrEngine({ langs: ['eng'], assetBase: '/ocr/' });
    try {
      const recognised = await engine.recognizePage({
        width: canvas.width,
        height: canvas.height,
        rgba: context.getImageData(0, 0, canvas.width, canvas.height).data,
      });
      return { text: recognised.text, confidence: recognised.confidence };
    } finally {
      engine.dispose();
    }
  }, OCR_ENGINE_MODULE);

  expect(result.text.toUpperCase()).toContain('OCR');
  expect(result.text.toUpperCase()).toContain('PROOF');
  expect(result.confidence).toBeGreaterThan(0);
  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});
