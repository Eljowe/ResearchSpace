/**
 * OCR engine against synthetic pages (M8-01).
 *
 * Runs the real tesseract.js engine in Node: the same `createOcrEngine`, the
 * same PNG encoding and the same JSON parsing the webview uses, with the
 * language data injected from `node_modules` so the test never depends on
 * `public/ocr` having been generated. The glyphs are a 5x7 bitmap table scaled
 * up here, which keeps the fixture deterministic and free of image files.
 */

import { afterAll, describe, expect, it } from 'vitest';
import type { OcrBitmap } from '../../../../src/lib/ocr/types';
import { createOcrEngine } from '../../../../src/services/ocr/engine';

/** LSTM-only English data, the same file the sync script copies. */
const ASSET_BASE = 'node_modules/@tesseract.js-data/eng/4.0.0_best_int';

/**
 * The word is drawn as strokes rather than a 5x7 bitmap table: blocky glyphs
 * are genuinely ambiguous for tesseract (a 5x7 `A` is an `H` with a bar across
 * the top and reads as one), while a stroked sans-serif at ~200px cap height
 * reads at 95+ confidence. Polylines are in a 0..5 by 0..7 box, y down, 7 the
 * baseline; curves are sampled arcs.
 */
type Point = readonly [x: number, y: number];
type Glyph = readonly (readonly Point[])[];

function arc(cx: number, cy: number, rx: number, ry: number, from: number, to: number): Point[] {
  const points: Point[] = [];
  for (let deg = from; deg <= to; deg += 6) {
    const t = (deg * Math.PI) / 180;
    points.push([cx + rx * Math.cos(t), cy + ry * Math.sin(t)]);
  }
  return points;
}

const GLYPHS: Readonly<Record<string, Glyph>> = {
  A: [
    [
      [0, 7],
      [2.5, 0],
      [5, 7],
    ],
    [
      [1.1, 4.8],
      [3.9, 4.8],
    ],
  ],
  N: [
    [
      [0, 7],
      [0, 0],
      [5, 7],
      [5, 0],
    ],
  ],
  C: [arc(2.5, 3.5, 2.3, 3.2, 50, 310)],
  H: [
    [
      [0, 0],
      [0, 7],
    ],
    [
      [5, 0],
      [5, 7],
    ],
    [
      [0, 3.5],
      [5, 3.5],
    ],
  ],
  O: [arc(2.5, 3.5, 2.3, 3.2, 90, 450)],
  R: [
    [
      [0, 7],
      [0, 0],
    ],
    [
      [0, 0],
      [3.4, 0],
      [4.4, 1],
      [4.4, 2.5],
      [3.4, 3.5],
      [0, 3.5],
    ],
    [
      [2.4, 3.5],
      [5, 7],
    ],
  ],
};

function blankBitmap(width: number, height: number): OcrBitmap {
  const rgba = new Uint8Array(width * height * 4);
  rgba.fill(255);
  return { width, height, rgba };
}

/**
 * Render `word` as black round-capped strokes on white. With the default 28px
 * cell the cap height is 196px, comfortably above tesseract's ~20px minimum.
 */
function renderWord(word: string, cell = 28, margin = 56, gapCells = 1.6): OcrBitmap {
  const gap = gapCells * cell;
  const width = Math.ceil(margin * 2 + word.length * 5 * cell + (word.length - 1) * gap);
  const height = Math.ceil(margin * 2 + 7 * cell);
  const bitmap = blankBitmap(width, height);
  const radius = 0.32 * cell;

  const stamp = (cx: number, cy: number): void => {
    for (let y = Math.floor(cy - radius); y <= Math.ceil(cy + radius); y += 1) {
      if (y < 0 || y >= height) continue;
      for (let x = Math.floor(cx - radius); x <= Math.ceil(cx + radius); x += 1) {
        if (x < 0 || x >= width) continue;
        const dx = x - cx;
        const dy = y - cy;
        if (dx * dx + dy * dy > radius * radius) continue;
        const i = (y * width + x) * 4;
        bitmap.rgba[i] = 0;
        bitmap.rgba[i + 1] = 0;
        bitmap.rgba[i + 2] = 0;
        bitmap.rgba[i + 3] = 255;
      }
    }
  };

  for (let letter = 0; letter < word.length; letter += 1) {
    const glyph = GLYPHS[word[letter]?.toUpperCase() ?? ''];
    if (glyph === undefined) {
      throw new Error(`no glyph for ${word[letter] ?? '?'}`);
    }
    const left = margin + letter * (5 * cell + gap);
    const top = margin;
    for (const line of glyph) {
      for (let i = 1; i < line.length; i += 1) {
        const from = line[i - 1];
        const to = line[i];
        if (from === undefined || to === undefined) continue;
        const steps = Math.max(
          1,
          Math.ceil(Math.hypot(to[0] - from[0], to[1] - from[1]) * cell * 2),
        );
        for (let step = 0; step <= steps; step += 1) {
          const t = step / steps;
          stamp(
            left + (from[0] + (to[0] - from[0]) * t) * cell,
            top + (from[1] + (to[1] - from[1]) * t) * cell,
          );
        }
      }
    }
  }

  return bitmap;
}

function wordsOf(result: Awaited<ReturnType<ReturnType<typeof createOcrEngine>['recognizePage']>>) {
  return result.blocks.flatMap((block) => block.lines.flatMap((line) => line.words));
}

describe('OCR engine (Node, real tesseract.js)', () => {
  const engine = createOcrEngine({ langs: ['eng'], assetBase: ASSET_BASE });

  afterAll(() => {
    engine.dispose();
  });

  it('recognises ANCHOR and reports a word box inside the bitmap', async () => {
    const bitmap = renderWord('ANCHOR');
    const started = performance.now();
    const result = await engine.recognizePage(bitmap);
    const wallMs = Math.round(performance.now() - started);

    // Reported by `npm test -- tests/unit/services/ocr`; no assertion on it.
    console.log(
      `[ocr] ANCHOR ${bitmap.width}x${bitmap.height}: ${wallMs} ms wall, ` +
        `${Math.round(result.durationMs)} ms engine, text=${JSON.stringify(result.text.trim())}`,
    );

    expect(result.width).toBe(bitmap.width);
    expect(result.height).toBe(bitmap.height);
    expect(result.langs).toEqual(['eng']);
    expect(result.confidence).toBeGreaterThanOrEqual(0);
    expect(result.confidence).toBeLessThanOrEqual(100);
    expect(result.text.toUpperCase()).toContain('ANCHOR');

    const words = wordsOf(result);
    expect(words.length).toBeGreaterThan(0);
    const anchor = words.find((word) => word.text.toUpperCase().includes('ANCHOR')) ?? words[0];
    expect(anchor).toBeDefined();
    if (anchor === undefined) return;
    expect(anchor.text.toUpperCase()).toContain('ANCHOR');
    expect(anchor.box.x).toBeGreaterThanOrEqual(0);
    expect(anchor.box.y).toBeGreaterThanOrEqual(0);
    expect(anchor.box.w).toBeGreaterThan(0);
    expect(anchor.box.h).toBeGreaterThan(0);
    expect(anchor.box.x + anchor.box.w).toBeLessThanOrEqual(bitmap.width);
    expect(anchor.box.y + anchor.box.h).toBeLessThanOrEqual(bitmap.height);

    // Line and block boxes use the same bitmap-pixel space.
    const line = result.blocks[0]?.lines[0];
    expect(line).toBeDefined();
    expect(line?.box.x).toBeGreaterThanOrEqual(0);
    expect(line?.box.y).toBeGreaterThanOrEqual(0);
  }, 30_000);

  it('reports an empty page for an all-white bitmap', async () => {
    const result = await engine.recognizePage(blankBitmap(640, 200));
    expect(result.text.trim()).toBe('');
    expect(result.blocks).toEqual([]);
    expect(result.width).toBe(640);
    expect(result.height).toBe(200);
  }, 30_000);

  it('rejects a bitmap whose buffer is too small', async () => {
    const engine2 = createOcrEngine({ langs: ['eng'], assetBase: ASSET_BASE });
    try {
      await expect(
        engine2.recognizePage({ width: 10, height: 10, rgba: new Uint8Array(4) }),
      ).rejects.toMatchObject({ code: 'E_OCR_INVALID' });
    } finally {
      engine2.dispose();
    }
  });

  it('rejects work after dispose instead of leaving it pending', async () => {
    const engine2 = createOcrEngine({ langs: ['eng'], assetBase: ASSET_BASE });
    engine2.dispose();
    await expect(engine2.recognizePage(blankBitmap(20, 20))).rejects.toMatchObject({
      code: 'E_OCR_DISPOSED',
    });
  });
});
