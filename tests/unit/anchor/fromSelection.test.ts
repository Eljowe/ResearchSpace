import { describe, expect, it } from 'vitest';
import { anchorFromSelection } from '../../../src/lib/anchor/fromSelection';
import { buildDoc } from './helpers';

const SENTENCES = [
  'Transformers changed natural language processing.',
  'Attention is all you need.',
  'The model attends to every token in the sequence.',
] as const;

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
    expect(result.message).toContain('Could not locate');
  });
});
