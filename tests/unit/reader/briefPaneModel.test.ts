import { describe, expect, it } from 'vitest';
import type { AnchorMethod } from '../../../src/lib/anchor/types';
import type { ClaimAnchor } from '../../../src/lib/brief/coverage';
import type { Claim, ClaimQuote } from '../../../src/lib/brief/schema';
import type { BriefGenerationPhase } from '../../../src/services/brief/generate';
import { createMockProvider } from '../../../src/services/llm/mock';
import type { BriefProviderResolution } from '../../../src/services/llm/selection';
import { MISSING_KEY_MESSAGE } from '../../../src/services/llm/selection';
import {
  generateDisabledReason,
  methodLabel,
  peekQuotesFor,
  phaseText,
  providerChipLabel,
  type GenerateAvailability,
} from '../../../src/features/reader/briefPaneModel';

const FIRST_QUOTE = 'a verbatim sentence copied from the document body';
const SECOND_QUOTE = 'another sentence copied verbatim from the same page';

function quote(text: string, page?: number): ClaimQuote {
  return page === undefined ? { text } : { text, page };
}

function claim(quotes: ClaimQuote[], id = 'claim-1'): Claim {
  return { id, text: 'A claim with quotes.', kind: 'result', quotes };
}

function anchor(overrides: Partial<ClaimAnchor> = {}): ClaimAnchor {
  return {
    claimId: 'claim-1',
    sectionId: 'method',
    quoteIndex: 0,
    quote: FIRST_QUOTE,
    page: 3,
    rects: [],
    prefix: '',
    suffix: '',
    charStart: 40,
    charEnd: 90,
    method: 'exact',
    confidence: 0.98,
    ...overrides,
  };
}

describe('generateDisabledReason', () => {
  const cases: { label: string; input: GenerateAvailability; expected: string | null }[] = [
    {
      label: 'asks for a PDF when none is open',
      input: { hasPdf: false, hasExtraction: false, sectionCount: 0 },
      expected: 'Open a PDF to generate a grounded brief from its sections.',
    },
    {
      label: 'blames extraction when the PDF has no index',
      input: { hasPdf: true, hasExtraction: false, sectionCount: 0 },
      expected:
        'Text extraction failed for this PDF, so there is no text to ground claims against.',
    },
    {
      label: 'reports missing sections when extraction produced none',
      input: { hasPdf: true, hasExtraction: true, sectionCount: 0 },
      expected: 'No top-level sections were detected, so there is nothing to summarise.',
    },
    {
      label: 'allows generation when every prerequisite is met',
      input: { hasPdf: true, hasExtraction: true, sectionCount: 3 },
      expected: null,
    },
  ];

  it.each(cases)('$label', ({ input, expected }) => {
    expect(generateDisabledReason(input)).toBe(expected);
  });

  it('reports only the first missing prerequisite', () => {
    expect(
      generateDisabledReason({ hasPdf: false, hasExtraction: false, sectionCount: 0 }),
    ).toMatch(/^Open a PDF/);
    expect(generateDisabledReason({ hasPdf: true, hasExtraction: false, sectionCount: 0 })).toMatch(
      /^Text extraction failed/,
    );
  });
});

describe('phaseText', () => {
  const cases: { phase: BriefGenerationPhase; expected: string }[] = [
    { phase: 'prompt', expected: 'Building the prompt from the detected sections' },
    { phase: 'model', expected: 'Asking the provider for a grounded brief' },
    { phase: 'grounding', expected: 'Resolving every quote against the PDF text' },
  ];

  it.each(cases)('describes the $phase phase', ({ phase, expected }) => {
    expect(phaseText(phase)).toBe(expected);
  });

  it('gives every phase distinct copy', () => {
    const lines = cases.map((entry) => phaseText(entry.phase));
    expect(new Set(lines).size).toBe(cases.length);
  });
});

describe('providerChipLabel', () => {
  const providerResolution: BriefProviderResolution = {
    kind: 'provider',
    id: 'anthropic',
    label: 'Anthropic',
    model: 'claude-haiku-4-5',
    provider: createMockProvider(),
  };

  const unavailableResolution: BriefProviderResolution = {
    kind: 'unavailable',
    id: 'anthropic',
    label: 'Anthropic',
    model: 'claude-sonnet-4-6',
    code: 'E_LLM_AUTH',
    reason: MISSING_KEY_MESSAGE,
  };

  it('says it is resolving before the first resolution', () => {
    expect(providerChipLabel(null)).toBe('Resolving provider…');
  });

  it('names the mock in document mode', () => {
    expect(providerChipLabel({ kind: 'mock' })).toBe('mock, document mode');
  });

  it('names the configured provider and model', () => {
    expect(providerChipLabel(providerResolution)).toBe('Anthropic, claude-haiku-4-5');
  });

  it('shows the failure copy, never a mock label, when the provider is unavailable', () => {
    const label = providerChipLabel(unavailableResolution);

    expect(label).toBe(MISSING_KEY_MESSAGE);
    expect(label).toContain('Settings → Providers');
    expect(label).not.toMatch(/mock/i);
  });

  it('matches the resolution a click would use for every kind', () => {
    const labels = [
      providerChipLabel(null),
      providerChipLabel({ kind: 'mock' }),
      providerChipLabel(providerResolution),
      providerChipLabel(unavailableResolution),
    ];

    expect(new Set(labels).size).toBe(labels.length);
  });
});

describe('peekQuotesFor', () => {
  it('pairs each quote with its anchor in quote order', () => {
    const subject = claim([quote(FIRST_QUOTE), quote(SECOND_QUOTE)]);
    const anchors = [
      anchor({ quoteIndex: 1, page: 7, method: 'fuzzy', confidence: 0.91 }),
      anchor({ quoteIndex: 0, page: 3, method: 'exact', confidence: 1 }),
    ];

    expect(peekQuotesFor(subject, anchors)).toEqual([
      { index: 0, text: FIRST_QUOTE, page: 3, method: 'exact', confidence: 1 },
      { index: 1, text: SECOND_QUOTE, page: 7, method: 'fuzzy', confidence: 0.91 },
    ]);
  });

  it('falls back to the quote page hint when the quote has no anchor', () => {
    const subject = claim([quote(FIRST_QUOTE, 5)]);

    expect(peekQuotesFor(subject, [])).toEqual([
      { index: 0, text: FIRST_QUOTE, page: 5, method: 'orphan', confidence: 0 },
    ]);
  });

  it('reports no page when neither an anchor nor a hint exists', () => {
    const subject = claim([quote(FIRST_QUOTE)]);

    expect(peekQuotesFor(subject, [])).toEqual([
      { index: 0, text: FIRST_QUOTE, page: null, method: 'orphan', confidence: 0 },
    ]);
  });

  it('keeps an orphan anchor unresolved instead of trusting the page hint', () => {
    const subject = claim([quote(FIRST_QUOTE, 2)]);
    const anchors = [anchor({ page: null, method: 'orphan', confidence: 0 })];

    expect(peekQuotesFor(subject, anchors)).toEqual([
      { index: 0, text: FIRST_QUOTE, page: null, method: 'orphan', confidence: 0 },
    ]);
  });

  it('ignores anchors that belong to another claim', () => {
    const subject = claim([quote(FIRST_QUOTE)]);
    const anchors = [anchor({ claimId: 'claim-2', page: 9, method: 'context', confidence: 0.75 })];

    expect(peekQuotesFor(subject, anchors)).toEqual([
      { index: 0, text: FIRST_QUOTE, page: null, method: 'orphan', confidence: 0 },
    ]);
  });

  it('returns no rows for a claim without quotes', () => {
    expect(peekQuotesFor(claim([]), [anchor()])).toEqual([]);
  });
});

describe('methodLabel', () => {
  const cases: { method: AnchorMethod; confidence: number; expected: string }[] = [
    { method: 'exact', confidence: 0.99, expected: 'exact match' },
    { method: 'orphan', confidence: 0, expected: 'not found' },
    { method: 'orphan', confidence: 0.82, expected: 'not found' },
    { method: 'fuzzy', confidence: 0.916, expected: 'fuzzy 0.92' },
    { method: 'context', confidence: 0.75, expected: 'context 0.75' },
    { method: 'fuzzy', confidence: 1.4, expected: 'fuzzy 1.00' },
    { method: 'fuzzy', confidence: -0.2, expected: 'fuzzy 0.00' },
    { method: 'context', confidence: Number.NaN, expected: 'context 0.00' },
    { method: 'context', confidence: Number.POSITIVE_INFINITY, expected: 'context 0.00' },
  ];

  it.each(cases)(
    'labels $method at $confidence as "$expected"',
    ({ method, confidence, expected }) => {
      expect(methodLabel(method, confidence)).toBe(expected);
    },
  );
});
