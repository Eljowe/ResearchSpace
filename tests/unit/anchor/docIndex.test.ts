import { describe, expect, it } from 'vitest';
import { buildDocIndex, ValueError } from '../../../src/lib/anchor/docIndex';
import type { PaperLayout } from '../../../src/lib/anchor/types';
import { normalize } from '../../../src/lib/text/normalize';
import { layoutForSentences } from './helpers';

const SENTENCES = ['Alpha beta gamma.', 'Delta epsilon zeta.'] as const;
const DOC_TEXT = SENTENCES.join(' ');
const LAYOUT = layoutForSentences([...SENTENCES], { perPage: 1 });

function failingWith(mutate: (layout: PaperLayout) => void): () => unknown {
  const copy = structuredClone(LAYOUT);
  mutate(copy);
  return () => buildDocIndex({ docText: DOC_TEXT, layout: copy });
}

describe('buildDocIndex', () => {
  it('normalises the text and derives the page lookup from item starts', () => {
    const index = buildDocIndex({ docText: DOC_TEXT, layout: structuredClone(LAYOUT) });

    expect(index.docText).toBe(DOC_TEXT);
    expect(index.norm).toBe(normalize(DOC_TEXT).norm);
    expect(index.segments.length).toBeGreaterThan(0);
    expect(index.layout.pageCount).toBe(2);

    expect(index.pageAt(0)).toBe(1);
    expect(index.pageAt(DOC_TEXT.indexOf('Delta'))).toBe(2);
    expect(index.pageAt(DOC_TEXT.length - 1)).toBe(2);
    // Offsets before the first item and past the last clamp to an edge page.
    expect(index.pageAt(-1)).toBe(1);
    expect(index.pageAt(10_000)).toBe(2);
  });

  it('does not mutate the layout it is given', () => {
    const layout = structuredClone(LAYOUT);
    buildDocIndex({ docText: DOC_TEXT, layout });

    expect(layout).toEqual(LAYOUT);
  });

  it('rejects an item range that runs past the document', () => {
    const fails = failingWith((layout) => {
      const item = layout.items[0];
      if (item !== undefined) item.charEnd = DOC_TEXT.length + 1;
    });

    expect(fails).toThrow(ValueError);
    expect(fails).toThrow(/past the end of docText/);
  });

  it('rejects a reversed item range', () => {
    expect(
      failingWith((layout) => {
        const item = layout.items[0];
        if (item !== undefined) item.charStart = item.charEnd + 1;
      }),
    ).toThrow(ValueError);
  });

  it('rejects a negative item offset', () => {
    expect(
      failingWith((layout) => {
        const item = layout.items[0];
        if (item !== undefined) item.charStart = -1;
      }),
    ).toThrow(ValueError);
  });

  it('rejects pages outside 1..pageCount', () => {
    expect(
      failingWith((layout) => {
        const item = layout.items[0];
        if (item !== undefined) item.page = 0;
      }),
    ).toThrow(/outside 1\.\.2/);

    expect(
      failingWith((layout) => {
        const item = layout.items[1];
        if (item !== undefined) item.page = 3;
      }),
    ).toThrow(/outside 1\.\.2/);
  });

  it('rejects page layouts that are not 1-based or are duplicated', () => {
    expect(
      failingWith((layout) => {
        const page = layout.pages[1];
        if (page !== undefined) page.page = 0;
      }),
    ).toThrow(ValueError);

    expect(
      failingWith((layout) => {
        layout.pages[1] = { page: 1, width: 595, height: 842 };
      }),
    ).toThrow(/listed twice/);
  });

  it('rejects a page list that does not match pageCount', () => {
    expect(
      failingWith((layout) => {
        layout.pages.pop();
      }),
    ).toThrow(/expected 2 page layouts/);
  });

  it('rejects items that are out of charStart order', () => {
    const three = layoutForSentences(['a b.', 'c d.', 'e f.'], { perPage: 1 });
    const reordered = structuredClone(three);
    const third = reordered.items[2];
    if (third !== undefined) third.charStart = 1;

    expect(() => buildDocIndex({ docText: 'a b. c d. e f.', layout: reordered })).toThrow(
      /ordered by charStart/,
    );
  });

  it('rejects structurally malformed input', () => {
    expect(() => buildDocIndex({ docText: DOC_TEXT, layout: { ...LAYOUT, pageCount: 0 } })).toThrow(
      ValueError,
    );
  });
});
