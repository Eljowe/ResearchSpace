/**
 * The runtime check behind `loadPdfJsHandle` (audit hygiene: no bare cast).
 *
 * `PdfJsHandle` is structural, so the loaded module cannot be proven by its
 * declared type. These cases pin the guard: a real `getDocument` passes, a
 * module that lost it fails, and a non-object fails without throwing. Loading
 * pdf.js itself is not part of this test; the guard is pure.
 */

import { describe, expect, it } from 'vitest';
import { isPdfJsHandle } from '../../../../src/services/pdf/render';

describe('isPdfJsHandle', () => {
  it('accepts an object whose getDocument is a function', () => {
    expect(isPdfJsHandle({ getDocument: () => undefined })).toBe(true);
    expect(isPdfJsHandle({ getDocument: () => undefined, GlobalWorkerOptions: {} })).toBe(true);
  });

  it('rejects an object without a getDocument function', () => {
    expect(isPdfJsHandle({})).toBe(false);
    expect(isPdfJsHandle({ getDocument: 'not a function' })).toBe(false);
    expect(isPdfJsHandle({ getDocument: null })).toBe(false);
  });

  it.each([null, undefined, 0, 'pdf.js', true])('rejects the non-object %j', (value) => {
    expect(isPdfJsHandle(value)).toBe(false);
  });
});
