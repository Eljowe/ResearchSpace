import { describe, expect, it } from 'vitest';
import {
  briefIssueLines,
  validateBriefCandidate,
  type BriefValidationError,
} from '../../../src/lib/brief/validate';
import type { Brief, ClaimKind } from '../../../src/lib/brief/schema';
import type { SectionRole } from '../../../src/lib/text/sections';
import { quoteWithWords, SECTION_IDS, validBrief } from './fixtures';

const options = { sectionIds: SECTION_IDS };

/** Title + abstract + section text, as the hosted pipeline supplies it. */
const GROUNDING = [
  'Sparse Routing at Scale',
  'We study sparse attention in transformer language models and report accuracy gains.',
  'We use sparse routing with a top two policy.',
  'Gains hold across all three model sizes studied.',
].join('\n');

/** A one-section brief with no v4 fields except the ones a case sets. */
function singleClaimBrief(kind: ClaimKind, quote: string, id = 'c1'): Brief {
  return {
    ...validBrief(),
    sections: [
      {
        sectionId: 's1',
        summary: 'The method section describes the routing approach.',
        claims: [{ id, text: 'One claim.', kind, quotes: [{ text: quote }] }],
      },
    ],
  };
}

function failures(raw: unknown): BriefValidationError[] {
  const result = validateBriefCandidate(raw, options);
  if (result.ok) throw new Error('expected validation to fail');
  return result.error;
}

describe('validateBriefCandidate', () => {
  it('parses a JSON string into a brief', () => {
    const result = validateBriefCandidate(JSON.stringify(validBrief()), options);

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.sections).toHaveLength(2);
  });

  it('accepts an already parsed value', () => {
    expect(validateBriefCandidate(validBrief(), options).ok).toBe(true);
  });

  it('rejects non-JSON without throwing', () => {
    const errors = failures('Here is your brief: {"tldr": "unterminated');

    expect(errors).toHaveLength(1);
    expect(errors[0]?.code).toBe('E_BRIEF_SCHEMA');
    expect(errors[0]?.line).toMatch(/^E_BRIEF_SCHEMA: response is not valid JSON/);
  });

  it('rejects a missing tldr with a schema code', () => {
    const candidate: Record<string, unknown> = { ...validBrief() };
    delete candidate['tldr'];

    const errors = failures(JSON.stringify(candidate));
    expect(errors.some((error) => error.code === 'E_BRIEF_SCHEMA')).toBe(true);
    expect(errors.map((error) => error.path)).toContain('tldr');
  });

  it.each([5, 61])('reports a %i-word quote as E_BRIEF_QUOTE', (words) => {
    const brief = validBrief();
    brief.sections[0]!.claims[0]!.quotes[0]!.text = quoteWithWords(words);

    const errors = failures(brief);
    expect(errors.map((error) => error.code)).toContain('E_BRIEF_QUOTE');
    expect(errors.map((error) => error.line)).toContainEqual(
      expect.stringMatching(
        new RegExp(`^E_BRIEF_QUOTE sections\\.0\\.claims\\.0\\.quotes\\.0\\.text: .*6-60 words`),
      ),
    );
  });

  it('reports an empty quotes array as E_BRIEF_QUOTE', () => {
    const brief = validBrief();
    brief.sections[0]!.claims[0]!.quotes = [];

    const errors = failures(brief);
    expect(errors.map((error) => error.code)).toContain('E_BRIEF_QUOTE');
    expect(errors.map((error) => error.path)).toContain('sections.0.claims.0.quotes');
  });

  it('reports an unknown section id as E_BRIEF_SECTION', () => {
    const brief = validBrief();
    brief.sections[0]!.sectionId = 's9';

    const errors = failures(brief);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.code).toBe('E_BRIEF_SECTION');
    expect(errors[0]?.line).toBe(
      'E_BRIEF_SECTION sections.0.sectionId: unknown section id "s9"; use one of: s1, s2',
    );
  });

  it('collects every issue rather than stopping at the first', () => {
    const brief = validBrief();
    brief.sections[0]!.claims[0]!.quotes[0]!.text = quoteWithWords(5);
    brief.sections[0]!.claims[1]!.quotes[0]!.text = quoteWithWords(61);

    const errors = failures(brief);
    const quoteErrors = errors.filter((error) => error.code === 'E_BRIEF_QUOTE');
    expect(quoteErrors.length).toBeGreaterThanOrEqual(2);
    expect(new Set(errors.map((error) => error.path)).size).toBe(errors.length);
  });

  it('never throws on malformed input', () => {
    for (const raw of [null, undefined, 42, [], 'null', '[]', { tldr: 7 }]) {
      expect(() => validateBriefCandidate(raw, options)).not.toThrow();
      expect(validateBriefCandidate(raw, options).ok).toBe(false);
    }
  });

  it('rejects a brief with no known sections', () => {
    const result = validateBriefCandidate(validBrief(), { sectionIds: [] });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.map((error) => error.code)).toEqual([
        'E_BRIEF_SECTION',
        'E_BRIEF_SECTION',
      ]);
    }
  });

  it('returns an empty issue list only on success', () => {
    const brief: Brief = validBrief();
    const result = validateBriefCandidate(brief, options);

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.tldr).toBe(brief.tldr);
  });

  it.each([
    { name: 'a ```json fence', open: '```json', close: '\n```' },
    { name: 'a bare ``` fence', open: '```', close: '\n```' },
    { name: 'an upper-case ```JSON fence', open: '```JSON', close: '\n```' },
  ])('parses a brief wrapped in $name', ({ open, close }) => {
    const raw = `${open}\n${JSON.stringify(validBrief())}${close}`;

    const result = validateBriefCandidate(raw, options);

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.sections).toHaveLength(2);
  });

  it('still validates the brief inside a fence', () => {
    const brief = validBrief();
    brief.sections[0]!.claims[0]!.quotes[0]!.text = quoteWithWords(5);
    const raw = `\`\`\`json\n${JSON.stringify(brief)}\n\`\`\``;

    const errors = failures(raw);

    expect(errors.map((error) => error.code)).toContain('E_BRIEF_QUOTE');
    expect(errors.map((error) => error.path)).toContain('sections.0.claims.0.quotes.0.text');
  });

  it('keeps the JSON message for garbage inside a fence', () => {
    const errors = failures('```json\nHere is your brief: {"tldr": "unterminated\n```');

    expect(errors).toHaveLength(1);
    expect(errors[0]?.line).toMatch(/^E_BRIEF_SCHEMA: response is not valid JSON/);
  });
});

describe('validateBriefCandidate v4 semantics', () => {
  const hosted = { sectionIds: SECTION_IDS, groundingText: GROUNDING };

  function hostedFailures(raw: unknown): BriefValidationError[] {
    const result = validateBriefCandidate(raw, hosted);
    if (result.ok) throw new Error('expected validation to fail');
    return result.error;
  }

  it.each([
    {
      name: 'accepts a reported outcome tagged result',
      quote: 'We find that sparse attention improves throughput by 12%',
      codes: [],
    },
    {
      name: 'rejects a requirement tagged result',
      quote: 'Systems must accommodate long contexts in production',
      codes: ['E_BRIEF_KIND'],
    },
  ])('$name', ({ quote, codes }) => {
    const brief = singleClaimBrief('result', quote);

    const result = validateBriefCandidate(brief, hosted);

    if (codes.length === 0) {
      expect(result.ok).toBe(true);
      return;
    }
    if (result.ok) throw new Error('expected validation to fail');
    expect(result.error.map((error) => error.code)).toEqual(codes);
    expect(result.error[0]?.line).toMatch(
      /^E_BRIEF_KIND sections\.0\.claims\.0\.kind: a result must report an outcome/,
    );
  });

  it.each([
    {
      name: 'accepts a value whose digits are quoted',
      value: '+3.2 points',
      quote: 'Accuracy improves by 3.2 points over the dense baseline',
      rejected: false,
    },
    {
      name: 'rejects a value whose digits are not quoted',
      value: '+3.2 points',
      quote: 'Accuracy improves by 8% over the dense baseline',
      rejected: true,
    },
  ])('$name', ({ value, quote, rejected }) => {
    const brief = singleClaimBrief('result', quote);
    brief.sections[0]!.claims[0]!.value = value;

    const result = validateBriefCandidate(brief, hosted);

    if (!rejected) {
      expect(result.ok).toBe(true);
      return;
    }
    if (result.ok) throw new Error('expected validation to fail');
    expect(result.error.map((error) => error.code)).toEqual(['E_BRIEF_NUMBER']);
    expect(result.error[0]?.path).toBe('sections.0.claims.0.value');
  });

  it.each([
    { name: 'accepts a study type', tags: ['empirical'], rejected: false },
    { name: 'accepts a term from the abstract', tags: ['sparse attention'], rejected: false },
    { name: 'rejects an invented tag', tags: ['transformers'], rejected: true },
  ])('$name', ({ tags, rejected }) => {
    const brief = validBrief();
    brief.tags = tags;

    const result = validateBriefCandidate(brief, hosted);

    if (!rejected) {
      expect(result.ok).toBe(true);
      return;
    }
    if (result.ok) throw new Error('expected validation to fail');
    expect(result.error.map((error) => error.code)).toEqual(['E_BRIEF_TAG']);
    expect(result.error[0]?.line).toBe(
      'E_BRIEF_TAG tags.0: tag "transformers" is not a study type and does not appear in the ' +
        'title, abstract, or section text; use a study type or copy the term verbatim',
    );
  });

  it('collects kind, number and tag issues in one pass', () => {
    const brief = singleClaimBrief(
      'result',
      'Systems must accommodate long contexts in production',
    );
    brief.sections[0]!.claims[0]!.value = '9.9';
    brief.tags = ['transformers'];

    const codes = hostedFailures(brief).map((error) => error.code);

    expect(codes).toEqual(['E_BRIEF_KIND', 'E_BRIEF_NUMBER', 'E_BRIEF_TAG']);
  });

  it('skips the v4 semantic checks when no grounding text is supplied', () => {
    // The local profile and direct callers omit `groundingText`; their prompt
    // never asked for outcome markers, copied numbers, or grounded tags.
    const brief = singleClaimBrief(
      'result',
      'Systems must accommodate long contexts in production',
    );

    expect(validateBriefCandidate(brief, { sectionIds: ['s1'] }).ok).toBe(true);
  });
});

describe('validateBriefCandidate result kind by section role', () => {
  function optionsFor(role: SectionRole | undefined) {
    return {
      sectionIds: ['s1'],
      groundingText: GROUNDING,
      ...(role === undefined ? {} : { sectionRoles: new Map<string, SectionRole>([['s1', role]]) }),
    };
  }

  const cases: {
    name: string;
    role: SectionRole | undefined;
    quote: string;
    accepted: boolean;
  }[] = [
    {
      name: 'rejects an introduction result whose only marker is a number',
      role: 'introduction',
      quote: 'We analysed 12 models in total across the benchmark',
      accepted: false,
    },
    {
      name: 'rejects a method result whose only marker is a count',
      role: 'method',
      quote: 'Each model uses 12 experts in the routing layer',
      accepted: false,
    },
    {
      name: 'accepts a method result that reports its own outcome',
      role: 'method',
      quote: 'We report that each model uses 12 experts per layer',
      accepted: true,
    },
    {
      name: 'accepts an introduction result that reports its own outcome',
      role: 'introduction',
      quote: 'We show that sparse attention improves throughput by 12%',
      accepted: true,
    },
    {
      name: 'keeps the wider marker in a results section',
      role: 'results',
      quote: 'Accuracy is 12 percent higher than the dense baseline',
      accepted: true,
    },
    {
      name: 'keeps the wider marker in an abstract section',
      role: 'abstract',
      quote: 'Models reach 12 percent accuracy on this benchmark',
      accepted: true,
    },
    {
      name: 'keeps the wider marker when no role was detected',
      role: undefined,
      quote: 'Models reach 12 percent accuracy on this benchmark',
      accepted: true,
    },
    {
      name: 'accepts a Finnish explicit outcome before an ä/ö word ending',
      role: 'introduction',
      quote: 'Havaitsimme selvästi, että ääni parani 5 prosenttiyksikköä',
      accepted: true,
    },
    {
      name: 'accepts a Finnish marker ending in ä',
      role: 'results',
      quote: 'Tarkkuus parani 5 prosenttiyksikköä verrattuna lähtötasoon',
      accepted: true,
    },
    {
      name: 'rejects a Finnish comparison word alone in a method section',
      role: 'method',
      quote: 'Tarkkuus oli korkeampi kuin aiempi lähtötaso',
      accepted: false,
    },
  ];

  it.each(cases)('$name', ({ role, quote, accepted }) => {
    const brief = singleClaimBrief('result', quote);

    const result = validateBriefCandidate(brief, optionsFor(role));

    if (accepted) {
      expect(result.ok).toBe(true);
      return;
    }
    if (result.ok) throw new Error('expected validation to fail');
    expect(result.error.map((error) => error.code)).toEqual(['E_BRIEF_KIND']);
    expect(result.error[0]?.line).toMatch(/must explicitly report this work's own outcome/);
  });
});

describe('briefIssueLines', () => {
  it('returns at most three `path: message` lines with no quote text', () => {
    const brief = validBrief();
    // 61 long words break both quote bounds, so two claims yield four issues.
    const sourceText = Array.from({ length: 61 }, (_, index) => `secretquote${index}`).join(' ');
    brief.sections[0]!.claims[0]!.quotes[0]!.text = sourceText;
    brief.sections[0]!.claims[1]!.quotes[0]!.text = sourceText;

    const errors = failures(brief);
    expect(errors.length).toBeGreaterThan(3);

    const lines = briefIssueLines(errors);

    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe('sections.0.claims.0.quotes.0.text: quote must be 6-60 words (got 61)');
    expect(lines[1]).toContain('sections.0.claims.0.quotes.0.text: quote must be 6-500 characters');
    for (const line of lines) expect(line).toMatch(/^[a-z0-9_.]+: /);
    expect(lines.join('\n')).not.toContain('secretquote');
    expect(lines.join('\n')).not.toContain(sourceText);
  });

  it('returns a single line for a root-level issue and honours the limit', () => {
    const errors = failures('Here is your brief: {"tldr": "unterminated');

    expect(briefIssueLines(errors, 1)).toHaveLength(1);
    expect(briefIssueLines(errors)[0]).toMatch(/^response is not valid JSON \(/);
  });
});
