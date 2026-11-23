import { describe, expect, it } from 'vitest';
import { ERROR_MESSAGES } from '../../../src/lib/errors';
import { readerErrorView, readerNotice } from '../../../src/features/reader/readerError';

const GENERIC_SUMMARY = 'Something went wrong. Try again; the local log holds the detail.';

interface ErrorCase {
  name: string;
  value: unknown;
  /** Code the UI shows next to the sentence. */
  code: string;
  /** Known sentence, or undefined when the generic line is expected. */
  mapped: string | undefined;
  detail: string | null;
}

const CASES: readonly ErrorCase[] = [
  {
    name: 'maps a known code to its sentence and keeps the raw message as detail',
    value: { code: 'E_IO', message: 'write failed at D:\\library\\paper.pdf' },
    code: 'E_IO',
    mapped: ERROR_MESSAGES.E_IO,
    detail: 'write failed at D:\\library\\paper.pdf',
  },
  {
    name: 'keeps an unknown code visible with the generic sentence',
    value: { code: 'E_ACME', message: 'upstream refused the request' },
    code: 'E_ACME',
    mapped: undefined,
    detail: 'upstream refused the request',
  },
  {
    name: 'treats a plain Error as E_INTERNAL and shows its message only in the details',
    value: new Error('boom'),
    code: 'E_INTERNAL',
    mapped: ERROR_MESSAGES.E_INTERNAL,
    detail: 'boom',
  },
  {
    name: 'treats a thrown object with a message as E_INTERNAL',
    value: { message: 'no code on this one' },
    code: 'E_INTERNAL',
    mapped: ERROR_MESSAGES.E_INTERNAL,
    detail: 'no code on this one',
  },
  {
    name: 'treats a thrown string as E_INTERNAL with the text as detail',
    value: 'plain text failure',
    code: 'E_INTERNAL',
    mapped: ERROR_MESSAGES.E_INTERNAL,
    detail: 'plain text failure',
  },
  {
    name: 'drops a detail that would only repeat the summary',
    value: { code: 'E_NOT_FOUND', message: ERROR_MESSAGES.E_NOT_FOUND },
    code: 'E_NOT_FOUND',
    mapped: ERROR_MESSAGES.E_NOT_FOUND,
    detail: null,
  },
  {
    name: 'drops a whitespace-only message',
    value: { code: 'E_IO', message: '   ' },
    code: 'E_IO',
    mapped: ERROR_MESSAGES.E_IO,
    detail: null,
  },
];

describe('readerErrorView', () => {
  it.each(CASES)('$name', ({ value, code, mapped, detail }) => {
    const view = readerErrorView(value);

    expect(view.code).toBe(code);
    expect(view.summary).toBe(mapped ?? GENERIC_SUMMARY);
    expect(view.detail).toBe(detail);
  });
});

describe('readerNotice', () => {
  it('carries app-authored text with no code and no raw detail', () => {
    const view = readerNotice('Anchoring a selection needs the extracted text layer.');

    expect(view).toEqual({
      code: null,
      summary: 'Anchoring a selection needs the extracted text layer.',
      detail: null,
      technical: null,
    });
  });
});

describe('readerErrorView technical details', () => {
  it('keeps a details string for the disclosure', () => {
    const view = readerErrorView({ code: 'E_IO', message: 'write failed', details: 'disk full' });

    expect(view.detail).toBe('write failed');
    expect(view.technical).toBe('disk full');
  });

  it('ignores details that are not a non-empty string', () => {
    expect(readerErrorView({ code: 'E_IO', details: { field: 'path' } }).technical).toBeNull();
    expect(readerErrorView({ code: 'E_IO', details: '   ' }).technical).toBeNull();
  });
});
