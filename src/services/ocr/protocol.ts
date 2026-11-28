/**
 * zod schemas for the OCR service boundaries (M8-01).
 *
 * The caller's page bitmap is the boundary: it comes from a canvas or another
 * service and is only promised to be "some object". tesseract's JSON tree is
 * parsed in `recognize.ts`, next to the mapping into `lib/ocr/types`.
 */

import { z } from 'zod';

export const ocrBitmapSchema = z
  .object({
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    rgba: z.union([z.instanceof(Uint8Array), z.instanceof(Uint8ClampedArray)]),
  })
  .refine((bitmap) => bitmap.rgba.length === bitmap.width * bitmap.height * 4, {
    message: 'rgba length must be width * height * 4',
  });
