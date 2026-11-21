import { buildDocIndex } from '../../../src/lib/anchor/docIndex';
import type { DocIndex, LayoutItem, PageLayout, PaperLayout } from '../../../src/lib/anchor/types';

export interface LayoutOptions {
  /** Sentences per page; default 3. */
  perPage?: number;
  fontSize?: number;
  width?: number;
  height?: number;
}

/**
 * Build a text layer where each sentence is one item, laid out down the page
 * and cycling through pages every `perPage` sentences.
 */
export function layoutForSentences(sentences: string[], options: LayoutOptions = {}): PaperLayout {
  const perPage = options.perPage ?? 3;
  const fontSize = options.fontSize ?? 10;
  const width = options.width ?? 595;
  const height = options.height ?? 842;
  const pageCount = Math.max(1, Math.ceil(sentences.length / perPage));

  const items: LayoutItem[] = [];
  const yByPage = new Map<number, number>();
  let cursor = 0;

  sentences.forEach((sentence, index) => {
    const page = Math.floor(index / perPage) + 1;
    const y = yByPage.get(page) ?? 72;
    items.push({
      page,
      x: 72,
      y,
      w: Math.min(width - 144, sentence.length * fontSize * 0.5),
      h: fontSize * 1.2,
      str: sentence,
      charStart: cursor,
      charEnd: cursor + sentence.length,
      fontSize,
      bold: false,
    });
    yByPage.set(page, y + fontSize * 1.6);
    cursor += sentence.length;
    if (index < sentences.length - 1) cursor += 1;
  });

  const pages: PageLayout[] = Array.from({ length: pageCount }, (_, index) => ({
    page: index + 1,
    width,
    height,
  }));

  return { pageCount, pages, items };
}

/** Document text joined with single spaces, plus its layout and page map. */
export function buildDoc(sentences: string[], options: LayoutOptions = {}): DocIndex {
  return buildDocIndex({
    docText: sentences.join(' '),
    layout: layoutForSentences(sentences, options),
  });
}
