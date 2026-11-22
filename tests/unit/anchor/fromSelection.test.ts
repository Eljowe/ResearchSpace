import { describe, expect, it } from 'vitest';
import { anchorFromSelection, splitSelection } from '../../../src/lib/anchor/fromSelection';
import { buildDoc } from './helpers';

const SENTENCES = [
  'Transformers changed natural language processing.',
  'Attention is all you need.',
  'The model attends to every token in the sequence.',
] as const;

function words(count: number, prefix: string): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix}${index + 1}`);
}

/** A 35-word run ending in a full stop: one full quote's worth. */
function passage(prefix: string): string {
  return [...words(34, prefix), `${prefix}done.`].join(' ');
}

function wordCount(text: string): number {
  return text.split(/\s+/u).filter((token) => token.length > 0).length;
}

describe('anchorFromSelection', () => {
  const doc = buildDoc([...SENTENCES]);

  it('resolves a verbatim selection back to its document range', () => {
    const result = anchorFromSelection(doc, SENTENCES[1]);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const expectedStart = doc.docText.indexOf(SENTENCES[1]);
    expect(result.anchor.method).toBe('exact');
    expect(result.anchor.confidence).toBe(1);
    expect(result.anchor.charStart).toBe(expectedStart);
    expect(result.anchor.charEnd).toBe(expectedStart + SENTENCES[1].length);
    expect(result.anchor.page).toBe(doc.pageAt(expectedStart));
    expect(result.anchor.rects.length).toBeGreaterThan(0);
    expect(result.anchor.rects[0]?.page).toBe(result.anchor.page);
    expect(result.partial).toBeUndefined();
  });

  it.each([
    {
      label: 'folded whitespace and a line break',
      text: '  Attention   is all\nyou need.  ',
      expected: SENTENCES[1],
    },
    {
      label: 'a sub-sentence span',
      text: 'every token in the sequence',
      expected: 'every token in the sequence',
    },
  ])('resolves a selection with $label', ({ text, expected }) => {
    const result = anchorFromSelection(doc, text);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.anchor.method).toBe('exact');
    expect(doc.docText.slice(result.anchor.charStart, result.anchor.charEnd)).toBe(expected);
  });

  it('takes the earliest occurrence when the quote is ambiguous', () => {
    const repeated = 'Dogs chase cats.';
    const ambiguous = buildDoc([repeated, repeated], { perPage: 1 });

    const first = anchorFromSelection(ambiguous, repeated);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.anchor.charStart).toBe(0);
    expect(first.anchor.page).toBe(1);

    const hinted = anchorFromSelection(ambiguous, repeated, { pageHint: 2 });
    expect(hinted.ok).toBe(true);
    if (!hinted.ok) return;
    expect(hinted.anchor.page).toBe(2);
    expect(hinted.anchor.charStart).toBe(ambiguous.docText.indexOf(repeated, 1));
  });

  it('reports an empty selection as a typed failure', () => {
    const result = anchorFromSelection(doc, '   \n\t ');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('empty-selection');
    expect(result.message.length).toBeGreaterThan(0);
  });

  it('reports text that cannot be located as a typed failure', () => {
    const result = anchorFromSelection(doc, 'Zzyzx quux frobnicate wobble');

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('not-located');
    expect(result.message).toContain('text layer');
    expect(result.message).not.toContain('Could not locate');
  });

  it('anchors an 80-word selection by merging its chunks', () => {
    const long = words(80, 'w').join(' ');
    const longDoc = buildDoc([long]);

    const result = anchorFromSelection(longDoc, long);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.partial).toBeUndefined();
    expect(result.anchor.method).toBe('exact');
    expect(result.anchor.confidence).toBe(1);
    expect(result.anchor.charStart).toBe(0);
    expect(result.anchor.charEnd).toBe(long.length);
    expect(longDoc.docText.slice(result.anchor.charStart, result.anchor.charEnd)).toBe(long);
    // Three quote-sized chunks, each contributing its own rectangle.
    expect(result.anchor.rects).toHaveLength(3);
  });

  it.each([
    {
      label: 'sentence ends',
      text: Array.from({ length: 5 }, () => 'alpha beta gamma delta epsilon zeta eta theta.').join(
        ' ',
      ),
    },
    { label: 'commas', text: `${words(20, 'c').join(', ')} ${words(20, 'd').join(', ')}` },
    { label: 'bare words', text: words(80, 'e').join(' ') },
  ])('keeps every chunk within the quote limits for $label', ({ text }) => {
    const chunks = splitSelection(text);

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(wordCount(chunk)).toBeLessThanOrEqual(35);
      expect(chunk.length).toBeLessThanOrEqual(300);
    }
    expect(chunks.join(' ')).toBe(text.replace(/\s+/gu, ' ').trim());
  });

  it('cuts at a sentence end when the window holds one', () => {
    const sentence = 'alpha beta gamma delta epsilon zeta eta theta.';
    const selection = Array.from({ length: 5 }, () => sentence).join(' ');

    const chunks = splitSelection(selection);

    expect(chunks).toHaveLength(2);
    expect(chunks[0]?.endsWith('.')).toBe(true);
    expect(chunks[1]?.endsWith('.')).toBe(true);
    expect(wordCount(chunks[0] ?? '')).toBeLessThanOrEqual(35);
  });

  it('skips an unresolvable chunk in the middle and marks the anchor partial', () => {
    const head = passage('h');
    const tail = passage('t');
    const middleDoc = buildDoc([`${head} ${tail}`]);
    // "No." is in the selection but not in the extracted text layer.
    const selection = `${head} No. ${tail}`;

    expect(splitSelection(selection)).toHaveLength(3);
    const result = anchorFromSelection(middleDoc, selection);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.partial).toBe(true);
    expect(result.anchor.charStart).toBe(0);
    expect(result.anchor.charEnd).toBe(middleDoc.docText.length);
    expect(result.anchor.quote.length).toBeLessThanOrEqual(300);
  });

  it('fails when the first chunk cannot be located', () => {
    const head = passage('h');
    const tail = passage('t');
    const middleDoc = buildDoc([`${head} ${tail}`]);

    const result = anchorFromSelection(middleDoc, `Zzyzx quux frobnicate wobble ${head} ${tail}`);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('not-located');
    expect(result.message).toContain('text layer');
  });

  it('fails when fewer than 60% of the chunks resolve', () => {
    const blocks = ['a', 'b', 'c', 'd', 'e'].map((prefix) => passage(prefix));
    const twoThirdsDoc = buildDoc([`${blocks[0]} ${blocks[1]}`]);

    const result = anchorFromSelection(twoThirdsDoc, blocks.join(' '));

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('not-located');
  });

  it('stores a quote truncated at a word boundary', () => {
    const long = words(80, 'w').join(' ');
    const longDoc = buildDoc([long]);

    const result = anchorFromSelection(longDoc, long);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { quote } = result.anchor;
    expect(quote.length).toBeLessThanOrEqual(300);
    expect(long.startsWith(quote)).toBe(true);
    expect(long.charAt(quote.length)).toBe(' ');
  });
});
