import { describe, expect, it } from 'vitest';
import {
  readerDocumentView,
  shouldReadStoredPdf,
  storedPdfFailureText,
} from '../../../src/features/reader/readerDocumentModel';

describe('shouldReadStoredPdf', () => {
  const cases: {
    label: string;
    input: Parameters<typeof shouldReadStoredPdf>[0];
    expected: boolean;
  }[] = [
    {
      label: 'reads a routed library paper once',
      input: { routed: true, sample: false, lookup: 'ready', alreadyAttempted: false },
      expected: true,
    },
    {
      label: 'does not read the sample route',
      input: { routed: false, sample: true, lookup: 'ready', alreadyAttempted: false },
      expected: false,
    },
    {
      label: 'does not read the sample paper id',
      input: { routed: true, sample: true, lookup: 'ready', alreadyAttempted: false },
      expected: false,
    },
    {
      label: 'waits for a missing row instead of asking for bytes',
      input: { routed: true, sample: false, lookup: 'missing', alreadyAttempted: false },
      expected: false,
    },
    {
      label: 'does not read while the library lookup is pending',
      input: { routed: true, sample: false, lookup: 'loading', alreadyAttempted: false },
      expected: false,
    },
    {
      label: 'does not repeat an attempt for the same source',
      input: { routed: true, sample: false, lookup: 'ready', alreadyAttempted: true },
      expected: false,
    },
  ];

  it.each(cases)('$label', ({ input, expected }) => {
    expect(shouldReadStoredPdf(input)).toBe(expected);
  });
});

describe('readerDocumentView', () => {
  const cases: {
    label: string;
    input: Parameters<typeof readerDocumentView>[0];
    expected: string;
  }[] = [
    {
      label: 'shows the sample stub with no route',
      input: { routed: false, sample: true, lookup: 'ready', pdfStatus: 'idle' },
      expected: 'stub',
    },
    {
      label: 'shows the sample stub for the sample paper id',
      input: { routed: true, sample: true, lookup: 'ready', pdfStatus: 'idle' },
      expected: 'stub',
    },
    {
      label: 'shows a ready PDF over every route state',
      input: { routed: true, sample: false, lookup: 'missing', pdfStatus: 'ready' },
      expected: 'pdf',
    },
    {
      label: 'shows loading while the stored file is read',
      input: { routed: true, sample: false, lookup: 'ready', pdfStatus: 'loading' },
      expected: 'loading',
    },
    {
      label: 'shows a typed error instead of the stub',
      input: { routed: true, sample: false, lookup: 'ready', pdfStatus: 'error' },
      expected: 'error',
    },
    {
      label: 'shows a pending read before the library answers',
      input: { routed: true, sample: false, lookup: 'loading', pdfStatus: 'idle' },
      expected: 'loading',
    },
    {
      label: 'shows missing for an id with no library row',
      input: { routed: true, sample: false, lookup: 'missing', pdfStatus: 'idle' },
      expected: 'missing',
    },
    {
      label: 'shows unavailable when the library lookup fails',
      input: { routed: true, sample: false, lookup: 'failed', pdfStatus: 'idle' },
      expected: 'unavailable',
    },
    {
      label: 'does not show the stub while a routed paper is idle',
      input: { routed: true, sample: false, lookup: 'ready', pdfStatus: 'idle' },
      expected: 'loading',
    },
  ];

  it.each(cases)('$label', ({ input, expected }) => {
    expect(readerDocumentView(input)).toBe(expected);
  });
});

describe('storedPdfFailureText', () => {
  it('names the browser limitation instead of a missing-file reason', () => {
    expect(storedPdfFailureText(new Error('missing'), false)).toEqual({
      code: 'E_NOT_FOUND',
      message:
        "Stored PDFs open only in the desktop app. This browser preview cannot show the paper's file.",
    });
  });

  it('keeps a typed E_NOT_FOUND honest on the desktop', () => {
    const error = Object.assign(new Error('source_pdf_read: not found'), { code: 'E_NOT_FOUND' });
    expect(storedPdfFailureText(error, true)).toEqual({
      code: 'E_NOT_FOUND',
      message: 'No stored PDF is attached to this paper. Import it again to attach the file.',
    });
  });

  it('passes through another typed desktop failure', () => {
    const error = Object.assign(new Error('disk unreadable'), { code: 'E_IO' });
    expect(storedPdfFailureText(error, true)).toEqual({
      code: 'E_IO',
      message: 'disk unreadable',
    });
  });

  it('falls back to an internal code for an untyped error', () => {
    expect(storedPdfFailureText('nope', true)).toEqual({
      code: 'E_IO',
      message: 'The stored PDF could not be read.',
    });
  });
});
