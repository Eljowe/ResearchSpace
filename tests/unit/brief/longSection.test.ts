import { describe, expect, it } from 'vitest';
import { validateLongSection } from '../../../src/lib/brief/longSection';
import type { BriefValidationError } from '../../../src/lib/brief/validate';
import { quoteWithWords } from './fixtures';

const SECTION_TEXT = [
  'We use sparse routing with a top two policy.',
  'Sparse routing reduces the compute needed per token by 40 percent.',
  'The results show clear gains across all model sizes studied.',
].join(' ');

const OPTIONS = { sectionId: 's1', groundingText: SECTION_TEXT };

/** A section answer with one method claim and one grounded result claim. */
function validCandidate(): Record<string, unknown> {
  return {
    summary: 'The method section describes sparse routing.',
    claims: [
      {
        text: 'The method routes each token to two experts.',
        kind: 'method',
        quotes: [{ text: 'We use sparse routing with a top two policy.' }],
      },
      {
        text: 'Sparse routing reduces compute per token.',
        kind: 'result',
        metric: 'compute',
        value: '40 percent',
        quotes: [{ text: 'Sparse routing reduces the compute needed per token by 40 percent.' }],
      },
    ],
  };
}

function failures(raw: unknown): BriefValidationError[] {
  const result = validateLongSection(raw, OPTIONS);
  if (result.ok) throw new Error('expected validation to fail');
  return result.error;
}

describe('validateLongSection', () => {
  it('accepts a valid section and scopes claim ids to it', () => {
    const result = validateLongSection(validCandidate(), OPTIONS);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.sectionId).toBe('s1');
    expect(result.value.claims.map((claim) => claim.id)).toEqual(['s1:c1', 's1:c2']);
    expect(result.value.claims[1]?.quotes[0]?.text).toContain('40 percent');
  });

  it('scopes ids from another section id too', () => {
    const result = validateLongSection(validCandidate(), {
      sectionId: 's7',
      groundingText: SECTION_TEXT,
    });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.claims.map((claim) => claim.id)).toEqual(['s7:c1', 's7:c2']);
  });

  it('rejects a quote longer than 60 words as E_BRIEF_QUOTE', () => {
    const candidate = validCandidate();
    const claims = candidate['claims'] as { quotes: { text: string }[] }[];
    const first = claims[0];
    if (first === undefined) throw new Error('fixture is missing its first claim');
    first.quotes[0] = { text: quoteWithWords(61) };

    const errors = failures(candidate);
    expect(errors.map((error) => error.code)).toContain('E_BRIEF_QUOTE');
  });

  it('rejects a result whose quotes report no outcome as E_BRIEF_KIND', () => {
    const candidate = validCandidate();
    const claims = candidate['claims'] as Record<string, unknown>[];
    claims[0] = {
      text: 'The routing layer is described here.',
      kind: 'result',
      quotes: [{ text: 'We describe the design of our routing layer here.' }],
    };

    const errors = failures(candidate);
    expect(errors.map((error) => error.code)).toContain('E_BRIEF_KIND');
  });

  it('rejects a stated number absent from its quotes as E_BRIEF_NUMBER', () => {
    const candidate = validCandidate();
    const claims = candidate['claims'] as Record<string, unknown>[];
    claims[0] = {
      text: 'The method improves accuracy.',
      kind: 'result',
      metric: 'accuracy',
      value: '+3.2 points',
      quotes: [{ text: 'The results show clear gains across all model sizes studied.' }],
    };

    const errors = failures(candidate);
    expect(errors.map((error) => error.code)).toContain('E_BRIEF_NUMBER');
  });

  it('rejects an unknown claim kind', () => {
    const candidate = validCandidate();
    const claims = candidate['claims'] as Record<string, unknown>[];
    claims[0] = {
      text: 'The routing layer is described here.',
      kind: 'finding',
      quotes: [{ text: 'We use sparse routing with a top two policy.' }],
    };

    const errors = failures(candidate);
    expect(errors.map((error) => error.code)).toContain('E_BRIEF_SCHEMA');
    expect(errors.map((error) => error.path)).toContain('claims.0.kind');
  });

  it('rejects a section summary longer than 80 words', () => {
    const candidate = validCandidate();
    candidate['summary'] = quoteWithWords(81);

    const errors = failures(candidate);
    expect(errors.some((error) => error.message.includes('80 words'))).toBe(true);
  });

  it('rejects non-JSON without throwing', () => {
    const errors = failures('Here is your section: {"summary": "unterminated');
    expect(errors[0]?.code).toBe('E_BRIEF_SCHEMA');
  });
});
