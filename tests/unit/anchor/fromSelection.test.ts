import { describe, expect, it } from 'vitest';
import { anchorFromSelection, splitSelection } from '../../../src/lib/anchor/fromSelection';
import { QUOTE_MAX_CHARS, QUOTE_MAX_WORDS } from '../../../src/lib/brief/schema';
import { buildDoc } from './helpers';

const SENTENCES = [
  'Transformers changed natural language processing.',
  'Attention is all you need.',
  'The model attends to every token in the sequence.',
] as const;

function words(count: number, prefix: string): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix}${index + 1}`);
}

/** A run ending in a full stop: one passage the chunker treats as a sentence. */
function passage(prefix: string, count = 35): string {
  return [...words(count - 1, prefix), `${prefix}done.`].join(' ');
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

  it('anchors a 150-word selection by merging its chunks', () => {
    const long = words(150, 'w').join(' ');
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
      text: Array.from({ length: 10 }, () => 'alpha beta gamma delta epsilon zeta eta theta.').join(
        ' ',
      ),
    },
    { label: 'commas', text: `${words(40, 'c').join(', ')} ${words(40, 'd').join(', ')}` },
    { label: 'bare words', text: words(80, 'e').join(' ') },
  ])('keeps every chunk within the quote limits for $label', ({ text }) => {
    const chunks = splitSelection(text);

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(wordCount(chunk)).toBeLessThanOrEqual(QUOTE_MAX_WORDS);
      expect(chunk.length).toBeLessThanOrEqual(QUOTE_MAX_CHARS);
    }
    expect(chunks.join(' ')).toBe(text.replace(/\s+/gu, ' ').trim());
  });

  it('cuts at a sentence end when the window holds one', () => {
    const sentence = 'alpha beta gamma delta epsilon zeta eta theta.';
    const selection = Array.from({ length: 9 }, () => sentence).join(' ');

    const chunks = splitSelection(selection);

    expect(chunks).toHaveLength(2);
    expect(chunks[0]?.endsWith('.')).toBe(true);
    expect(chunks[1]?.endsWith('.')).toBe(true);
    expect(wordCount(chunks[0] ?? '')).toBeLessThanOrEqual(QUOTE_MAX_WORDS);
  });

  it('skips an unresolvable chunk in the middle and marks the anchor partial', () => {
    const head = passage('h');
    const tail = passage('t');
    // A whole sentence the text layer does not contain, long enough to fill a
    // chunk by itself so the head still ends its chunk at the full stop.
    const missing = passage('z', 60);
    const middleDoc = buildDoc([`${head} ${tail}`]);
    const selection = `${head} ${missing} ${tail}`;

    expect(splitSelection(selection)).toHaveLength(3);
    const result = anchorFromSelection(middleDoc, selection);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.partial).toBe(true);
    expect(result.anchor.charStart).toBe(0);
    expect(result.anchor.charEnd).toBe(middleDoc.docText.length);
    expect(result.anchor.quote.length).toBeLessThanOrEqual(QUOTE_MAX_CHARS);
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
    const long = words(160, 'w').join(' ');
    const longDoc = buildDoc([long]);

    const result = anchorFromSelection(longDoc, long);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { quote } = result.anchor;
    expect(quote.length).toBeLessThanOrEqual(QUOTE_MAX_CHARS);
    expect(long.startsWith(quote)).toBe(true);
    expect(long.charAt(quote.length)).toBe(' ');
  });
});
