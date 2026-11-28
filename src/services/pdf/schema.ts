/**
 * Boundary schemas and version stamp for PDF text extraction.
 *
 * `ExtractedItem` is the `LayoutItem` of `src/lib/anchor/types.ts` exactly: the
 * resolver's `rectsForRange` consumes these boxes as PDF points with a top-left
 * origin, so the two must not drift apart.
 *
 * `EXTRACTOR_VERSION` is part of the extraction contract (ARCHITECTURE section
 * 5, step 9): it is stored with every extracted document, and stored anchors are
 * re-resolved when it changes. Bump the part after `@` on any change to item
 * geometry, text assembly or ordering; bump the dependency major when pdf.js
 * changes how it reports text.
 *
 * SEC-01 moved the dependency from 5.7.284 to 6.5.438 and the major moved with
 * it, for provenance: the contract string names the parser generation, not just
 * the shape, and `scripts/generate-labels.ts` compares it with the installed
 * major. The text did not change — docText and layout hashes are byte-identical
 * on all 14 eval fixtures (see the SEC-01 commit) — so the bump costs one
 * re-extraction per paper and leaves anchor geometry, stored anchors and brief
 * cache keys (contentHash, promptVersion, model) untouched.
 */

import { z } from 'zod';

export const EXTRACTOR_VERSION = 'pdfjs-dist@6.v1';

export const extractedItemSchema = z.object({
  page: z.number().int().positive(),
  x: z.number(),
  y: z.number(),
  w: z.number().nonnegative(),
  h: z.number().nonnegative(),
  str: z.string().min(1),
  charStart: z.number().int().nonnegative(),
  charEnd: z.number().int().nonnegative(),
  fontSize: z.number().positive(),
  bold: z.boolean(),
});

export type ExtractedItem = z.infer<typeof extractedItemSchema>;

/**
 * A page's slice of `docText`, end-exclusive. Distinct from the anchor layer's
 * `PageText`, which carries the page's raw text rather than its range.
 *
 * `origin` records which layer produced the page's text once OCR lands (TASKS
 * M8-03): `text` for pdf.js, `ocr` for a recognised page. It stays optional so
 * records written before OCR, and every existing caller and fixture, keep
 * parsing; absent means `text`.
 */
export const pageTextSchema = z.object({
  page: z.number().int().positive(),
  charStart: z.number().int().nonnegative(),
  charEnd: z.number().int().nonnegative(),
  origin: z.enum(['text', 'ocr']).optional(),
});

export type PageText = z.infer<typeof pageTextSchema>;

export const pageLayoutSchema = z.object({
  page: z.number().int().positive(),
  width: z.number().positive(),
  height: z.number().positive(),
});

export const paperLayoutSchema = z.object({
  pageCount: z.number().int().positive(),
  pages: z.array(pageLayoutSchema).min(1),
  items: z.array(extractedItemSchema),
});

export const extractionResultSchema = z
  .object({
    extractorVersion: z.string().min(1),
    docText: z.string(),
    pages: z.array(pageTextSchema),
    layout: paperLayoutSchema,
    /** Non-fatal problems (dropped items, empty pages); user-visible, not a failure. */
    warnings: z.array(z.string()),
  })
  .superRefine(({ docText, pages, layout }, ctx) => {
    if (layout.pages.length !== layout.pageCount) {
      ctx.addIssue({
        code: 'custom',
        path: ['layout', 'pages'],
        message: `expected ${layout.pageCount} page layouts, got ${layout.pages.length}`,
      });
    }
    if (pages.length !== layout.pageCount) {
      ctx.addIssue({
        code: 'custom',
        path: ['pages'],
        message: `expected ${layout.pageCount} page ranges, got ${pages.length}`,
      });
    }

    let previousEnd = 0;
    for (let index = 0; index < pages.length; index += 1) {
      const range = pages[index];
      if (range === undefined) continue;
      if (range.page !== index + 1) {
        ctx.addIssue({
          code: 'custom',
          path: ['pages', index, 'page'],
          message: `expected page ${index + 1}, got ${range.page}`,
        });
      }
      if (range.charEnd < range.charStart) {
        ctx.addIssue({
          code: 'custom',
          path: ['pages', index, 'charEnd'],
          message: 'charEnd is before charStart',
        });
      }
      if (range.charStart < previousEnd) {
        ctx.addIssue({
          code: 'custom',
          path: ['pages', index, 'charStart'],
          message: `page range starts at ${range.charStart}, before the previous page ends at ${previousEnd}`,
        });
      }
      if (range.charEnd > docText.length) {
        ctx.addIssue({
          code: 'custom',
          path: ['pages', index, 'charEnd'],
          message: `charEnd ${range.charEnd} is past the end of docText (${docText.length})`,
        });
      }
      previousEnd = range.charEnd;
    }
  });

export type ExtractionResult = z.infer<typeof extractionResultSchema>;
