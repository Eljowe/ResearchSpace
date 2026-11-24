import { describe, expect, it } from 'vitest';
import {
  MAX_PDF_PAGES,
  PDF_PAGE_WARNING_THRESHOLD,
  pdfPageCountVerdict,
} from '../../../src/lib/pdf/limits';

describe('pdfPageCountVerdict', () => {
  it('uses the documented 800 / 1,000-page boundaries', () => {
    expect(PDF_PAGE_WARNING_THRESHOLD).toBe(800);
    expect(MAX_PDF_PAGES).toBe(1_000);
  });

  it.each([
    { pageCount: 0, status: 'accept' },
    { pageCount: 1, status: 'accept' },
    { pageCount: 800, status: 'accept' },
    { pageCount: 801, status: 'warn' },
    { pageCount: 1_000, status: 'warn' },
    { pageCount: 1_001, status: 'refuse' },
  ])('classifies $pageCount pages as $status', ({ pageCount, status }) => {
    expect(pdfPageCountVerdict(pageCount).status).toBe(status);
  });

  it('carries the threshold a warning names and the limit a refusal names', () => {
    expect(pdfPageCountVerdict(801)).toEqual({ status: 'warn', pageCount: 801, threshold: 800 });
    expect(pdfPageCountVerdict(1_001)).toEqual({
      status: 'refuse',
      pageCount: 1_001,
      limit: 1_000,
    });
  });
});
