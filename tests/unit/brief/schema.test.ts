import { describe, expect, it } from 'vitest';
import {
  MAX_OPEN_QUESTIONS,
  MAX_TAGS,
  MAX_TERMS,
  OVERVIEW_MAX_WORDS,
  briefSchema,
} from '../../../src/lib/brief/schema';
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

/** A six-word quote padded to exactly `chars` characters, to test the char cap alone. */
function quoteWithChars(chars: number): string {
  return `a a a a a ${'b'.repeat(chars - 10)}`;
}

describe('brief schema', () => {
  it('accepts a grounded brief', () => {
    const parsed = briefSchema.safeParse(validBrief());
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.sections[0]?.claims[0]?.quotes[0]?.page).toBe(2);
    }
  });

  it.each([5, 61])('rejects a quote of %i words', (words) => {
    const brief = validBrief();
    firstClaim(brief).quotes[0]!.text = quoteWithWords(words);

    const messages = issueMessages(brief);
    expect(messages).toContainEqual(expect.stringMatching(/quote must be 6-60 words/));
  });

  it.each([6, 59, 60])('accepts a quote of exactly %i words', (words) => {
    const brief = validBrief();
    firstClaim(brief).quotes[0]!.text = quoteWithWords(words);

    expect(briefSchema.safeParse(brief).success).toBe(true);
  });

  it.each([499, 500])('accepts a quote of %i characters', (chars) => {
    const brief = validBrief();
    firstClaim(brief).quotes[0]!.text = quoteWithChars(chars);

    expect(briefSchema.safeParse(brief).success).toBe(true);
  });

  it('rejects a quote longer than 500 characters', () => {
    const brief = validBrief();
    firstClaim(brief).quotes[0]!.text = quoteWithChars(501);

    expect(issueMessages(brief)).toContainEqual(
      expect.stringMatching(/quote must be 6-500 characters/),
    );
  });

  it('defaults a section with no claims key to an empty claims array', () => {
    const candidate: Record<string, unknown> = { ...validBrief() };
    const sections = candidate['sections'] as Array<Record<string, unknown>>;
    const first = sections[0];
    if (first === undefined) throw new Error('fixture has no first section');
    delete first['claims'];

    const parsed = briefSchema.safeParse(candidate);
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.sections[0]?.claims).toEqual([]);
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

  it('accepts a page hint that is not a positive integer', () => {
    const brief = validBrief();
    firstClaim(brief).quotes[0]!.page = 0;

    expect(briefSchema.safeParse(brief).success).toBe(false);
  });

  it('accepts a brief@3-shaped brief with no v4 fields', () => {
    const parsed = briefSchema.safeParse(validBrief());

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.overview).toBeUndefined();
      expect(parsed.data.tags).toBeUndefined();
      expect(parsed.data.sections[0]?.claims[0]?.value).toBeUndefined();
    }
  });

  it('accepts the v4 overview, tags, and result metric', () => {
    const brief = validBrief();
    brief.overview = {
      contribution: 'A sparse routing policy that keeps accuracy while cutting compute.',
      researchQuestion: 'Can routing cut compute without losing accuracy?',
      studyType: 'empirical',
      dataAndSetting: null,
    };
    brief.tags = ['empirical', 'sparse routing'];
    const claim = firstClaim(brief);
    claim.metric = 'accuracy';
    claim.value = '+3.2 points';
    claim.comparison = 'vs. dense baseline';

    const parsed = briefSchema.safeParse(brief);

    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.overview?.studyType).toBe('empirical');
      expect(parsed.data.tags).toEqual(['empirical', 'sparse routing']);
      expect(parsed.data.sections[0]?.claims[0]?.value).toBe('+3.2 points');
    }
  });

  it('rejects an overview contribution over 40 words', () => {
    const brief = validBrief();
    brief.overview = { contribution: quoteWithWords(OVERVIEW_MAX_WORDS + 1) };

    expect(issueMessages(brief)).toContainEqual(
      expect.stringMatching(/overview contribution must be at most 40 words/),
    );
  });

  it('rejects an unknown study type', () => {
    const candidate: Record<string, unknown> = {
      ...validBrief(),
      overview: { contribution: 'A contribution.', studyType: 'anecdote' },
    };

    expect(briefSchema.safeParse(candidate).success).toBe(false);
  });

  it('rejects more than 8 tags', () => {
    const brief = validBrief();
    brief.tags = Array.from({ length: MAX_TAGS + 1 }, (_, index) => `tag-${index}`);

    expect(briefSchema.safeParse(brief).success).toBe(false);
  });

  it('defaults truncation to an empty list for a body stored before the field existed', () => {
    const candidate: Record<string, unknown> = { ...validBrief() };
    delete candidate['truncation'];

    const parsed = briefSchema.safeParse(candidate);
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.truncation).toEqual([]);
  });

  it('accepts truncation entries with counts within the section length', () => {
    const brief = validBrief();
    brief.truncation = [
      { sectionId: 's1', charsSent: 12_000, charsTotal: 30_000 },
      { sectionId: 's2', charsSent: 500, charsTotal: 500 },
    ];

    const parsed = briefSchema.safeParse(brief);
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.truncation[1]?.charsSent).toBe(500);
  });

  it('rejects a truncation entry that sent more than the section holds', () => {
    const brief = validBrief();
    brief.truncation = [{ sectionId: 's1', charsSent: 501, charsTotal: 500 }];

    expect(issueMessages(brief)).toContainEqual(
      expect.stringMatching(/charsSent must not exceed charsTotal/),
    );
  });

  it('rejects duplicate truncation section ids', () => {
    const brief = validBrief();
    brief.truncation = [
      { sectionId: 's1', charsSent: 10, charsTotal: 20 },
      { sectionId: 's1', charsSent: 10, charsTotal: 20 },
    ];

    expect(issueMessages(brief)).toContainEqual(
      expect.stringMatching(/duplicate truncation section "s1"/),
    );
  });

  it('accepts a brief with no skipped list, as every stored brief before the field', () => {
    const candidate: Record<string, unknown> = { ...validBrief() };
    delete candidate['skipped'];

    const parsed = briefSchema.safeParse(candidate);
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.skipped).toBeUndefined();
  });

  it('accepts and keeps skipped entries for sections absent from the body', () => {
    const brief = validBrief();
    brief.skipped = [{ sectionId: 's9', code: 'E_BRIEF_SCHEMA' }];

    const parsed = briefSchema.safeParse(brief);
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.skipped).toEqual(brief.skipped);
  });

  it('strips an unknown extra key on a skipped entry instead of rejecting it', () => {
    const candidate: Record<string, unknown> = {
      ...validBrief(),
      skipped: [{ sectionId: 's9', code: 'E_BRIEF_SCHEMA', detail: 'provider text' }],
    };

    const parsed = briefSchema.safeParse(candidate);
    expect(parsed.success).toBe(true);
    if (parsed.success)
      expect(parsed.data.skipped).toEqual([{ sectionId: 's9', code: 'E_BRIEF_SCHEMA' }]);
  });

  it('rejects a skipped entry with an empty id or code', () => {
    const brief = validBrief();
    brief.skipped = [{ sectionId: '', code: 'E_BRIEF_SCHEMA' }];

    expect(briefSchema.safeParse(brief).success).toBe(false);
  });
});
