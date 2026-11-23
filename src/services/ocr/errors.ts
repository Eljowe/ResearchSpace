/**
 * The one error type the OCR service raises.
 *
 * Codes are stable for callers and for `lib/errors` mapping later; `message` is
 * for the log and for tests, never for paper text (the engine never sees any).
 */

import type { OcrErrorCode } from '../../lib/ocr/types';

export class OcrError extends Error {
  readonly code: OcrErrorCode;

  constructor(code: OcrErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'OcrError';
    this.code = code;
  }
}
