/**
 * A `DocIndex` over the stub article in `db/seed.ts`, standing in for the layout
 * that pdf.js extraction will produce. One text-layer item per sentence, three
 * synthetic pages, and real char ranges into `sampleArticleText` so the anchor
 * resolver and the rect mapping run end to end without a PDF.
 */

import { buildDocIndex } from '../../lib/anchor/docIndex';
import type { DocIndex, LayoutItem, PageLayout, PaperLayout } from '../../lib/anchor/types';
import { sampleArticle, sampleArticleText } from '../../db/seed';

export interface StubSentence {
  paragraphId: string;
  /** 1-based paragraph number, for the reader's location hint. */
  paragraphNumber: number;
  /** 0-based sentence index inside its paragraph. */
  index: number;
  /** Original offsets into `sampleArticleText`. */
  start: number;
  end: number;
}

export interface StubDocument {
  index: DocIndex;
  sentences: StubSentence[];
}

const PAGE_WIDTH = 595.28;
const PAGE_HEIGHT = 841.89;
const STUB_PAGE_COUNT = 3;
const SENTENCE_ADVANCE = 18;
const MARGIN_X = 72;
const FIRST_Y = 96;

export function buildStubDocument(): StubDocument {
  const items: LayoutItem[] = [];
  const sentences: StubSentence[] = [];
  const yByPage = new Map<number, number>();

  let cursor = 0;
  let sentenceNumber = 0;

  sampleArticle.paragraphs.forEach((paragraph, paragraphIndex) => {
    paragraph.sentences.forEach((sentence, index) => {
      const page = (sentenceNumber % STUB_PAGE_COUNT) + 1;
      const bold = index === 0;
      const fontSize = bold ? 12 : 11;
      const y = yByPage.get(page) ?? FIRST_Y;
      const start = cursor;
      const end = start + sentence.length;

      items.push({
        page,
        x: MARGIN_X,
        y,
        w: Math.min(PAGE_WIDTH - 2 * MARGIN_X, sentence.length * fontSize * 0.5),
        h: fontSize * 1.2,
        str: sentence,
        charStart: start,
        charEnd: end,
        fontSize,
        bold,
      });
      sentences.push({
        paragraphId: paragraph.id,
        paragraphNumber: paragraphIndex + 1,
        index,
        start,
        end,
      });

      yByPage.set(page, y + SENTENCE_ADVANCE);
      cursor = end;
      sentenceNumber += 1;
      if (index < paragraph.sentences.length - 1) cursor += 1;
    });

    if (paragraphIndex < sampleArticle.paragraphs.length - 1) cursor += 2;
  });

  const pages: PageLayout[] = Array.from({ length: STUB_PAGE_COUNT }, (_, index) => ({
    page: index + 1,
    width: PAGE_WIDTH,
    height: PAGE_HEIGHT,
  }));
  const layout: PaperLayout = { pageCount: STUB_PAGE_COUNT, pages, items };

  return {
    index: buildDocIndex({ docText: sampleArticleText, layout }),
    sentences,
  };
}
