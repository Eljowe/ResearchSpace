import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CHUNK_OVERLAP,
  MAX_SECTION_CHUNKS,
  mergeChunkSections,
  splitSectionIntoChunks,
} from '../../../src/lib/brief/chunkSection';
import { SUMMARY_MAX_WORDS, type BriefSection, type Claim } from '../../../src/lib/brief/schema';
import { wordCount } from '../../../src/lib/text/sentences';

function numberedSentences(count: number): string {
  return Array.from(
    { length: count },
    (_, index) => `Sentence ${index} describes a distinct routing finding clearly.`,
  ).join(' ');
}

function makeClaim(id: string, quote: string): Claim {
  return { id, text: 'A claim about the section.', kind: 'method', quotes: [{ text: quote }] };
}

function makeSection(summary: string, claims: readonly Claim[]): BriefSection {
  return { sectionId: 's1', summary, claims: [...claims] };
}

const QUOTE_A = 'We use sparse routing with a top two policy.';
const QUOTE_B = 'Sparse routing reduces the compute needed per token.';
const QUOTE_C = 'Gains hold across all three model sizes studied.';

interface ShortCase {
  name: string;
  text: string;
  maxChars: number;
}

const shortCases: ShortCase[] = [
  { name: 'an empty text', text: '', maxChars: 100 },
  { name: 'a short text', text: 'Short section.', maxChars: 100 },
  { name: 'a text exactly at the budget', text: 'x'.repeat(100), maxChars: 100 },
];

describe('splitSectionIntoChunks', () => {
  it.each(shortCases)('returns one chunk for $name', ({ text, maxChars }) => {
    expect(splitSectionIntoChunks(text, { maxChars })).toEqual({
      chunks: [{ index: 0, text, charStart: 0, charEnd: text.length }],
      charsCovered: text.length,
      truncated: false,
    });
  });

  it('splits long text into overlapping chunks at sentence boundaries', () => {
    const text = numberedSentences(40);
    const plan = splitSectionIntoChunks(text, { maxChars: 500, overlapChars: 100 });

    expect(plan.chunks.length).toBeGreaterThan(1);
    expect(plan.truncated).toBe(false);
    expect(plan.charsCovered).toBe(text.length);
    expect(plan.chunks[plan.chunks.length - 1]?.charEnd).toBe(text.length);

    plan.chunks.forEach((chunk, index) => {
      expect(chunk.index).toBe(index);
      expect(chunk.text).toBe(text.slice(chunk.charStart, chunk.charEnd));
      expect(chunk.text.length).toBeLessThanOrEqual(500);
      expect(chunk.text.startsWith(' ')).toBe(false);

      const previous = plan.chunks[index - 1];
      if (previous !== undefined) {
        expect(chunk.charStart).toBeGreaterThan(previous.charStart);
        expect(chunk.charStart).toBeLessThan(previous.charEnd);
        expect(previous.charEnd - chunk.charStart).toBeLessThanOrEqual(100);
      }

      const isLast = index === plan.chunks.length - 1;
      if (!isLast) expect(chunk.text.endsWith('.')).toBe(true);
    });
  });

  it('cuts at paragraph breaks when the window holds one', () => {
    const text = Array.from(
      { length: 30 },
      (_, index) => `Paragraph ${index} describes one finding in detail.`,
    ).join('\n\n');
    const plan = splitSectionIntoChunks(text, { maxChars: 400, overlapChars: 80 });

    expect(plan.chunks.length).toBeGreaterThan(1);
    expect(plan.truncated).toBe(false);
    plan.chunks.forEach((chunk, index) => {
      expect(chunk.text.length).toBeLessThanOrEqual(400);
      if (index < plan.chunks.length - 1) expect(chunk.text.endsWith('\n\n')).toBe(true);
    });
  });

  it('stops at maxChunks on very long text and reports the truncation', () => {
    const text = numberedSentences(200);
    const plan = splitSectionIntoChunks(text, { maxChars: 200, overlapChars: 50, maxChunks: 3 });

    expect(plan.chunks).toHaveLength(3);
    expect(plan.truncated).toBe(true);
    expect(plan.charsCovered).toBe(plan.chunks[plan.chunks.length - 1]?.charEnd);
    expect(plan.charsCovered).toBeLessThan(text.length);
    plan.chunks.forEach((chunk, index) => {
      expect(chunk.text.length).toBeLessThanOrEqual(200);
      const previous = plan.chunks[index - 1];
      if (previous !== undefined) expect(chunk.charStart).toBeGreaterThan(previous.charStart);
    });
  });

  it('defaults to MAX_SECTION_CHUNKS chunks', () => {
    const text = numberedSentences(500);
    const plan = splitSectionIntoChunks(text, { maxChars: 100, overlapChars: 10 });

    expect(DEFAULT_CHUNK_OVERLAP).toBe(800);
    expect(plan.chunks).toHaveLength(MAX_SECTION_CHUNKS);
    expect(plan.truncated).toBe(true);
  });

  it.each([
    {
      name: 'a text with no whitespace at all',
      text: 'a'.repeat(1_000),
      maxChars: 100,
      overlapChars: 10,
      maxChunks: 8,
    },
    {
      name: 'an overlap at least the chunk size',
      text: 'b'.repeat(500),
      maxChars: 50,
      overlapChars: 80,
      maxChunks: 4,
    },
  ])('always advances on $name', ({ text, maxChars, overlapChars, maxChunks }) => {
    const plan = splitSectionIntoChunks(text, { maxChars, overlapChars, maxChunks });

    expect(plan.chunks).toHaveLength(maxChunks);
    expect(plan.truncated).toBe(true);
    expect(plan.charsCovered).toBeLessThan(text.length);
    plan.chunks.forEach((chunk, index) => {
      expect(chunk.text).toBe(text.slice(chunk.charStart, chunk.charEnd));
      expect(chunk.text.length).toBeLessThanOrEqual(maxChars);
      const previous = plan.chunks[index - 1];
      if (previous !== undefined) expect(chunk.charStart).toBeGreaterThan(previous.charStart);
    });
  });
});

interface MergeCase {
  name: string;
  chunks: BriefSection[];
  expectedQuotes: string[];
}

const mergeCases: MergeCase[] = [
  {
    name: 'drops an identical quote repeated from the overlap',
    chunks: [
      makeSection('First chunk.', [makeClaim('s1:c1', QUOTE_A), makeClaim('s1:c2', QUOTE_B)]),
      makeSection('Second chunk.', [makeClaim('s1:c1', QUOTE_A), makeClaim('s1:c2', QUOTE_C)]),
    ],
    expectedQuotes: [QUOTE_A, QUOTE_B, QUOTE_C],
  },
  {
    name: 'drops a superstring of a kept quote',
    chunks: [
      makeSection('First chunk.', [makeClaim('s1:c1', QUOTE_A)]),
      makeSection('Second chunk.', [
        makeClaim('s1:c1', `Evidence: ${QUOTE_A} More evidence follows.`),
      ]),
    ],
    expectedQuotes: [QUOTE_A],
  },
  {
    name: 'drops a substring of a kept quote of at least 20 characters',
    chunks: [
      makeSection('First chunk.', [makeClaim('s1:c1', QUOTE_A)]),
      makeSection('Second chunk.', [makeClaim('s1:c1', 'sparse routing with a top two policy.')]),
    ],
    expectedQuotes: [QUOTE_A],
  },
  {
    name: 'keeps a substring shorter than 20 characters',
    chunks: [
      makeSection('First chunk.', [makeClaim('s1:c1', QUOTE_A)]),
      makeSection('Second chunk.', [makeClaim('s1:c1', 'top two policy.')]),
    ],
    expectedQuotes: [QUOTE_A, 'top two policy.'],
  },
  {
    name: 'drops a quote differing only in case and whitespace',
    chunks: [
      makeSection('First chunk.', [makeClaim('s1:c1', QUOTE_A)]),
      makeSection('Second chunk.', [
        makeClaim('s1:c1', '  WE   USE sparse routing with a top two policy.  '),
      ]),
    ],
    expectedQuotes: [QUOTE_A],
  },
];

describe('mergeChunkSections', () => {
  it.each(mergeCases)('$name', ({ chunks, expectedQuotes }) => {
    const merged = mergeChunkSections('s1', chunks);

    expect(merged.sectionId).toBe('s1');
    expect(merged.claims.map((claim) => claim.quotes[0]?.text)).toEqual(expectedQuotes);
    expect(merged.claims.map((claim) => claim.id)).toEqual(
      expectedQuotes.map((_, index) => `s1:c${index + 1}`),
    );
  });

  it('preserves the other fields of a kept claim', () => {
    const claim: Claim = {
      ...makeClaim('s1:c9', QUOTE_B),
      kind: 'result',
      metric: 'compute',
      value: '40 percent',
    };
    const merged = mergeChunkSections('s2', [makeSection('Summary.', [claim])]);

    expect(merged.claims[0]).toEqual({ ...claim, id: 's2:c1' });
  });

  it('combines distinct summaries and skips empty and duplicated ones', () => {
    const merged = mergeChunkSections('s1', [
      makeSection('First describes the method.', []),
      makeSection('', []),
      makeSection('   ', []),
      makeSection('First describes the method.', []),
      makeSection('Second adds the results.', []),
    ]);

    expect(merged.summary).toBe('First describes the method. Second adds the results.');
  });

  it('caps the merged summary at SUMMARY_MAX_WORDS words', () => {
    const first = Array.from({ length: 50 }, (_, index) => `alpha${index}`).join(' ');
    const second = Array.from({ length: 50 }, (_, index) => `beta${index}`).join(' ');
    const merged = mergeChunkSections('s1', [makeSection(first, []), makeSection(second, [])]);

    expect(wordCount(merged.summary)).toBeLessThanOrEqual(SUMMARY_MAX_WORDS);
    expect(wordCount(merged.summary)).toBe(SUMMARY_MAX_WORDS);
    expect(merged.summary.startsWith('alpha0')).toBe(true);
  });

  it('returns an empty section for no chunks', () => {
    expect(mergeChunkSections('s9', [])).toEqual({ sectionId: 's9', summary: '', claims: [] });
  });
});
