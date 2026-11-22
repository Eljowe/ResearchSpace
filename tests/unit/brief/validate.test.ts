import { describe, expect, it } from 'vitest';
import {
  briefIssueLines,
  validateBriefCandidate,
  type BriefValidationError,
} from '../../../src/lib/brief/validate';
import type { Brief } from '../../../src/lib/brief/schema';
import { quoteWithWords, SECTION_IDS, validBrief } from './fixtures';

const options = { sectionIds: SECTION_IDS };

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

  it.each([5, 36])('reports a %i-word quote as E_BRIEF_QUOTE', (words) => {
    const brief = validBrief();
    brief.sections[0]!.claims[0]!.quotes[0]!.text = quoteWithWords(words);

    const errors = failures(brief);
    expect(errors.map((error) => error.code)).toContain('E_BRIEF_QUOTE');
    expect(errors.map((error) => error.line)).toContainEqual(
      expect.stringMatching(
        new RegExp(`^E_BRIEF_QUOTE sections\\.0\\.claims\\.0\\.quotes\\.0\\.text: .*6-35 words`),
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
    brief.sections[0]!.claims[1]!.quotes[0]!.text = quoteWithWords(36);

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

describe('briefIssueLines', () => {
  it('returns at most three `path: message` lines with no quote text', () => {
    const brief = validBrief();
    // 36 long words break both quote bounds, so two claims yield four issues.
    const sourceText = Array.from({ length: 36 }, (_, index) => `secretquote${index}`).join(' ');
    brief.sections[0]!.claims[0]!.quotes[0]!.text = sourceText;
    brief.sections[0]!.claims[1]!.quotes[0]!.text = sourceText;

    const errors = failures(brief);
    expect(errors.length).toBeGreaterThan(3);

    const lines = briefIssueLines(errors);

    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe('sections.0.claims.0.quotes.0.text: quote must be 6-35 words (got 36)');
    expect(lines[1]).toContain('sections.0.claims.0.quotes.0.text: quote must be 6-300 characters');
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
