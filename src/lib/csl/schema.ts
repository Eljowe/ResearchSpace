/**
 * Validation for the CSL-JSON subset this app stores and edits.
 *
 * `sources.csl_json` is authoritative (`docs/DATA-MODEL.md` section 5), so a
 * user edit crosses the IPC boundary as CSL and is validated on both sides:
 * these schemas in the renderer, and `validate_csl` in
 * `src-tauri/src/db/sources.rs` in the desktop shell.
 *
 * The subset matches `src/lib/csl/types.ts`. Unknown item types are rejected:
 * the import layer normalises whatever it does not recognise to `document`
 * before storing, so a stored record with an unknown type is a bug, not data.
 * Extra CSL fields are kept (`looseObject`) so editing a title does not drop
 * publisher, editors, or anything else the record already carries.
 */

import { z } from 'zod';

/** CSL item types this app round-trips; see `docs/EXPORT.md` section 3. */
export const CSL_ITEM_TYPES = [
  'article-journal',
  'article',
  'paper-conference',
  'book',
  'chapter',
  'thesis',
  'report',
  'webpage',
  'manuscript',
  'preprint',
  'document',
  'other',
] as const;

export type CslItemType = (typeof CSL_ITEM_TYPES)[number];

/**
 * CSL `date-parts`: at least one and at most four integers per date, with the
 * month and day in their calendar ranges. Rejecting here means the form can
 * show the error before anything is sent.
 */
export const cslDatePartsSchema = z
  .array(z.array(z.number().int().min(1)).min(1).max(4))
  .min(1)
  .superRefine((dates, ctx) => {
    dates.forEach((parts, index) => {
      const month = parts[1];
      if (month !== undefined && (month < 1 || month > 12)) {
        ctx.addIssue({
          code: 'custom',
          path: [index, 1],
          message: 'Month must be between 1 and 12.',
        });
      }

      const day = parts[2];
      if (day !== undefined && (day < 1 || day > 31)) {
        ctx.addIssue({
          code: 'custom',
          path: [index, 2],
          message: 'Day must be between 1 and 31.',
        });
      }
    });
  });

export const cslDateSchema = z.looseObject({
  'date-parts': cslDatePartsSchema.optional(),
  raw: z.string().optional(),
  year: z.number().int().optional(),
});

export const cslNameSchema = z.looseObject({
  family: z.string().optional(),
  given: z.string().optional(),
  literal: z.string().optional(),
  suffix: z.string().optional(),
});

/**
 * One CSL-JSON item. `title` is required and non-empty: a source with no title
 * is flagged `metadata_incomplete`, and the edit form is the place that fills
 * it in, never a blank write.
 */
export const cslItemSchema = z.looseObject({
  id: z.string().min(1).optional(),
  type: z.enum(CSL_ITEM_TYPES),
  title: z.string().trim().min(1),
  author: z.array(cslNameSchema).optional(),
  issued: cslDateSchema.optional(),
  'container-title': z.string().optional(),
  page: z.string().optional(),
  volume: z.string().optional(),
  issue: z.string().optional(),
  DOI: z.string().optional(),
  URL: z.string().optional(),
  abstract: z.string().optional(),
});

export type ValidatedCslItem = z.infer<typeof cslItemSchema>;
