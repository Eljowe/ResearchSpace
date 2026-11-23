/**
 * zod schemas for the OCR service boundaries (M8-01).
 *
 * Two external inputs are parsed here: the messages crossing into the worker
 * (structured clone gives no guarantees beyond "some object") and tesseract's
 * JSON tree, which is third-party output. Both are narrowed to the types in
 * `lib/ocr/types`, so no `any` reaches the engine.
 */

import { z } from 'zod';
import { OCR_ERROR_CODES } from '../../lib/ocr/types';

export const ocrBitmapSchema = z
  .object({
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    rgba: z.union([z.instanceof(Uint8Array), z.instanceof(Uint8ClampedArray)]),
  })
  .refine((bitmap) => bitmap.rgba.length === bitmap.width * bitmap.height * 4, {
    message: 'rgba length must be width * height * 4',
  });

const langSchema = z.string().regex(/^[a-z][a-z0-9_]*$/, 'not a tesseract language code');

export const ocrWorkerRequestSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('init'),
    langs: z.array(langSchema).min(1),
    assetBase: z.string().min(1),
  }),
  z.object({
    type: z.literal('recognize'),
    id: z.number().int().positive(),
    bitmap: ocrBitmapSchema,
  }),
]);

const boxSchema = z.object({
  x: z.number(),
  y: z.number(),
  w: z.number().nonnegative(),
  h: z.number().nonnegative(),
});

const wordSchema = z.object({
  text: z.string(),
  confidence: z.number(),
  box: boxSchema,
});

const lineSchema = z.object({
  text: z.string(),
  confidence: z.number(),
  box: boxSchema,
  words: z.array(wordSchema),
});

const blockSchema = z.object({
  text: z.string(),
  confidence: z.number(),
  box: boxSchema,
  lines: z.array(lineSchema),
});

export const ocrPageResultSchema = z.object({
  text: z.string(),
  confidence: z.number(),
  width: z.number().int().nonnegative(),
  height: z.number().int().nonnegative(),
  langs: z.array(z.string()).min(1),
  blocks: z.array(blockSchema),
  durationMs: z.number().nonnegative(),
});

export const ocrWorkerResponseSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('progress'),
    id: z.number().int().nonnegative(),
    status: z.string(),
    progress: z.number(),
  }),
  z.object({
    type: z.literal('result'),
    id: z.number().int().positive(),
    result: ocrPageResultSchema,
  }),
  z.object({
    type: z.literal('error'),
    id: z.number().int().nonnegative(),
    error: z.object({
      code: z.enum(OCR_ERROR_CODES),
      message: z.string(),
    }),
  }),
]);
