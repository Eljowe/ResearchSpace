/**
 * Builds the `DocIndex` the anchor resolver works on: normalise the document,
 * keep the segment map back to original offsets, and derive the offset -> page
 * lookup from the text layer items.
 *
 * The boundary is parsed with zod; anything structurally wrong (items outside
 * the text, pages outside 1..pageCount, items out of order) is a `ValueError`
 * rather than a silently corrupt index.
 */

import { z } from 'zod';
import { normalize } from '../text/normalize';
import type { DocIndex, PaperLayout } from './types';

export class ValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValueError';
  }
}

const layoutItemSchema = z.object({
  page: z.number().int(),
  x: z.number(),
  y: z.number(),
  w: z.number().nonnegative(),
  h: z.number().nonnegative(),
  str: z.string(),
  charStart: z.number().int().nonnegative(),
  charEnd: z.number().int().nonnegative(),
  fontSize: z.number().positive(),
  bold: z.boolean(),
});

const pageLayoutSchema = z.object({
  page: z.number().int().positive(),
  width: z.number().positive(),
  height: z.number().positive(),
});

const paperLayoutSchema = z.object({
  pageCount: z.number().int().positive(),
  pages: z.array(pageLayoutSchema).min(1),
  items: z.array(layoutItemSchema),
});

const buildInputSchema = z
  .object({
    docText: z.string(),
    layout: paperLayoutSchema,
  })
  .superRefine(({ docText, layout }, ctx) => {
    const { pageCount, pages, items } = layout;

    if (pages.length !== pageCount) {
      ctx.addIssue({
        code: 'custom',
        path: ['layout', 'pages'],
        message: `expected ${pageCount} page layouts, got ${pages.length}`,
      });
    }

    const seenPages = new Set<number>();
    for (let index = 0; index < pages.length; index += 1) {
      const page = pages[index];
      if (page === undefined) continue;
      if (page.page > pageCount) {
        ctx.addIssue({
          code: 'custom',
          path: ['layout', 'pages', index, 'page'],
          message: `page ${page.page} is outside 1..${pageCount}`,
        });
      }
      if (seenPages.has(page.page)) {
        ctx.addIssue({
          code: 'custom',
          path: ['layout', 'pages', index, 'page'],
          message: `page ${page.page} is listed twice`,
        });
      }
      seenPages.add(page.page);
    }

    let previousStart = -1;
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index];
      if (item === undefined) continue;

      if (item.page < 1 || item.page > pageCount) {
        ctx.addIssue({
          code: 'custom',
          path: ['layout', 'items', index, 'page'],
          message: `item page ${item.page} is outside 1..${pageCount}`,
        });
      }
      if (item.charStart > item.charEnd) {
        ctx.addIssue({
          code: 'custom',
          path: ['layout', 'items', index, 'charStart'],
          message: 'charStart is after charEnd',
        });
      }
      if (item.charEnd > docText.length) {
        ctx.addIssue({
          code: 'custom',
          path: ['layout', 'items', index, 'charEnd'],
          message: `charEnd ${item.charEnd} is past the end of docText (${docText.length})`,
        });
      }
      if (item.charStart < previousStart) {
        ctx.addIssue({
          code: 'custom',
          path: ['layout', 'items', index, 'charStart'],
          message: 'items must be ordered by charStart',
        });
      }
      previousStart = item.charStart;
    }
  });

export interface BuildDocIndexInput {
  docText: string;
  layout: PaperLayout;
}

/**
 * Build a resolver index. Pure and synchronous; the returned `pageAt` binary-
 * searches the layout items, which must be ordered by `charStart`.
 */
export function buildDocIndex(input: BuildDocIndexInput): DocIndex {
  const parsed = buildInputSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue === undefined ? '' : issue.path.join('.');
    const message = issue === undefined ? 'invalid document index input' : issue.message;
    throw new ValueError(path.length > 0 ? `${path}: ${message}` : message);
  }

  const { docText, layout } = parsed.data;
  const { norm, segments } = normalize(docText);
  const items = layout.items;
  const pageLayout: PaperLayout = layout;

  const pageAt = (origOffset: number): number => {
    if (items.length === 0) return 1;

    let low = 0;
    let high = items.length - 1;
    let best = 0;
    while (low <= high) {
      const mid = (low + high) >>> 1;
      const item = items[mid];
      if (item === undefined) break;
      if (item.charStart <= origOffset) {
        best = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return items[best]?.page ?? 1;
  };

  return { docText, norm, segments, layout: pageLayout, pageAt };
}
