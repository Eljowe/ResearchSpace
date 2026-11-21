import { describe, expect, it } from 'vitest';
import { MAX_OPEN_QUESTIONS, MAX_TERMS, briefSchema } from '../../../src/lib/brief/schema';
import type { Brief } from '../../../src/lib/brief/schema';
import { quoteWithWords, validBrief } from './fixtures';

function firstClaim(brief: Brief) {
  const claim = brief.sections[0]?.claims[0];
  if (claim === undefined) throw new Error('fixture has no first claim');
  return claim;
}

function issueMessages(brief: unknown): string[] {
  const parsed = briefSchema.safeParse(brief);
  return parsed.success ? [] : parsed.error.issues.map((issue) => issue.message);
}

describe('brief schema', () => {
  it('accepts a grounded brief', () => {
    const parsed = briefSchema.safeParse(validBrief());
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.sections[0]?.claims[0]?.quotes[0]?.page).toBe(2);
    }
  });

  it.each([5, 26])('rejects a quote of %i words', (words) => {
    const brief = validBrief();
    firstClaim(brief).quotes[0]!.text = quoteWithWords(words);

    const messages = issueMessages(brief);
    expect(messages).toContainEqual(expect.stringMatching(/quote must be 6-25 words/));
  });

  it.each([6, 25])('accepts a quote of exactly %i words', (words) => {
    const brief = validBrief();
    firstClaim(brief).quotes[0]!.text = quoteWithWords(words);

    expect(briefSchema.safeParse(brief).success).toBe(true);
  });

  it('rejects a quote longer than 300 characters', () => {
    const brief = validBrief();
    firstClaim(brief).quotes[0]!.text = `${quoteWithWords(20)} ${'x'.repeat(300)}`;

    expect(issueMessages(brief)).toContainEqual(
      expect.stringMatching(/quote must be 6-300 characters/),
    );
  });

  it('rejects a claim with no quotes', () => {
    const brief = validBrief();
    firstClaim(brief).quotes = [];

    const parsed = briefSchema.safeParse(brief);
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.map((issue) => issue.path.join('.'))).toContain(
        'sections.0.claims.0.quotes',
      );
    }
  });

  it('rejects more than three quotes on one claim', () => {
    const brief = validBrief();
    firstClaim(brief).quotes = Array.from({ length: 4 }, (_, index) => ({
      text: `A grounded quote number ${index + 1} for the fixture`,
    }));

    expect(briefSchema.safeParse(brief).success).toBe(false);
  });

  it('rejects duplicate claim ids across sections', () => {
    const brief = validBrief();
    const second = brief.sections[1]?.claims[0];
    if (second === undefined) throw new Error('fixture has no second section claim');
    second.id = 'c1';

    expect(issueMessages(brief)).toContainEqual(expect.stringMatching(/duplicate claim id "c1"/));
  });

  it('rejects an unknown claim kind', () => {
    const brief = validBrief();
    // Deliberately outside the union: the validator must not trust provider text.
    firstClaim(brief).kind =
      'opinion' as unknown as Brief['sections'][number]['claims'][number]['kind'];

    expect(briefSchema.safeParse(brief).success).toBe(false);
  });

  it('rejects a missing tldr', () => {
    const candidate: Record<string, unknown> = { ...validBrief() };
    delete candidate['tldr'];

    const parsed = briefSchema.safeParse(candidate);
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.map((issue) => issue.path.join('.'))).toContain('tldr');
    }
  });

  it('rejects a tldr over 60 words', () => {
    const brief = validBrief();
    brief.tldr = quoteWithWords(61);

    expect(issueMessages(brief)).toContainEqual(
      expect.stringMatching(/tldr must be at most 60 words/),
    );
  });

  it('rejects a section summary over 80 words', () => {
    const brief = validBrief();
    const section = brief.sections[0];
    if (section === undefined) throw new Error('fixture has no section');
    section.summary = quoteWithWords(81);

    expect(issueMessages(brief)).toContainEqual(
      expect.stringMatching(/section summary must be at most 80 words/),
    );
  });

  it('rejects more than 8 terms', () => {
    const brief = validBrief();
    brief.terms = Array.from({ length: MAX_TERMS + 1 }, (_, index) => ({ term: `term-${index}` }));

    expect(briefSchema.safeParse(brief).success).toBe(false);
  });

  it('rejects more than 5 open questions', () => {
    const brief = validBrief();
    brief.openQuestions = Array.from(
      { length: MAX_OPEN_QUESTIONS + 1 },
      (_, index) => `Question ${index}?`,
    );

    expect(briefSchema.safeParse(brief).success).toBe(false);
  });

  it('rejects a page hint that is not a positive integer', () => {
    const brief = validBrief();
    firstClaim(brief).quotes[0]!.page = 0;

    expect(briefSchema.safeParse(brief).success).toBe(false);
  });
});
