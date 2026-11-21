import { describe, expect, it } from 'vitest';
import {
  ERROR_MESSAGES,
  describeError,
  errorLike,
  errorMessage,
  messageFor,
} from '../../src/lib/errors';
import { COMMAND_ERROR_CODES } from '../../src/services/contracts';

/** App-level codes the audit found in UI error strips, beyond the IPC contract. */
const APP_CODES = [
  'E_PDF_NO_TEXT',
  'E_PDF_LOAD',
  'E_PDF_RENDER',
  'E_PDF_TEXT',
  'E_LLM_AUTH',
  'E_LLM_RATE_LIMIT',
  'E_LLM_TIMEOUT',
  'E_LLM_SCHEMA',
  'E_LLM_CONTEXT',
  'E_LLM_UPSTREAM',
  'E_LLM_PROVIDER',
  'E_EXPORT',
  'E_BRIEF_SCHEMA',
  'E_BRIEF_QUOTE',
  'E_BRIEF_SECTION',
  'E_BRIEF_INPUT',
] as const;

describe('errorMessage', () => {
  it.each([...COMMAND_ERROR_CODES, ...APP_CODES].map((code) => ({ code })))(
    'maps $code to one human sentence',
    ({ code }) => {
      const sentence = errorMessage({ code });
      expect(sentence.length).toBeGreaterThan(20);
      expect(sentence).not.toContain(code);
      expect(sentence).not.toBe(errorMessage({ code: 'E_UKNOWN_TEST' }));
    },
  );

  it('covers every command code in the table', () => {
    for (const code of COMMAND_ERROR_CODES) {
      expect(ERROR_MESSAGES[code]).toBeTypeOf('string');
    }
  });

  it('falls back to a generic line that keeps the unknown code', () => {
    const sentence = errorMessage({ code: 'E_DB' });
    expect(sentence).toContain('E_DB');
    expect(sentence.startsWith('Something went wrong')).toBe(true);
  });

  it('never echoes the raw message body', () => {
    const sentence = errorMessage({
      code: 'E_IO',
      message: 'upstream body: token=secret and 40 lines of paper text',
    });
    expect(sentence).not.toContain('upstream body');
    expect(sentence).not.toContain('secret');
    expect(sentence).not.toContain('paper text');
  });
});

describe('errorLike', () => {
  it.each([
    { label: 'a coded error', input: { code: 'E_IO', message: 'x' }, code: 'E_IO' },
    { label: 'an empty object', input: {}, code: 'E_INTERNAL' },
    { label: 'a plain Error', input: new Error('boom'), code: 'E_INTERNAL' },
    { label: 'null', input: null, code: 'E_INTERNAL' },
    { label: 'a non-string code', input: { code: 7 }, code: 'E_INTERNAL' },
    { label: 'an empty code', input: { code: '' }, code: 'E_INTERNAL' },
  ])('turns $label into $code', ({ input, code }) => {
    expect(errorLike(input).code).toBe(code);
  });
});

describe('messageFor', () => {
  it('uses the sentence for a coded error', () => {
    expect(messageFor({ code: 'E_PDF_CORRUPT' })).toBe(ERROR_MESSAGES['E_PDF_CORRUPT']);
  });

  it('does not leak an unknown Error message and shows E_INTERNAL', () => {
    const sentence = messageFor(new Error('parser said: raw pdf bytes are broken'));
    expect(sentence).not.toContain('raw pdf bytes');
    expect(sentence).toBe(ERROR_MESSAGES['E_INTERNAL']);
  });
});

describe('describeError', () => {
  it('keeps the code in front of the sentence', () => {
    expect(describeError({ code: 'E_NOT_FOUND' })).toBe(
      `E_NOT_FOUND: ${ERROR_MESSAGES['E_NOT_FOUND']}`,
    );
  });

  it('prefixes E_INTERNAL for a non-coded value', () => {
    expect(describeError('nope')).toMatch(/^E_INTERNAL: /);
  });
});
