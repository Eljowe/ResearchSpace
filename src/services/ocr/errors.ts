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

/**
 * A readable detail for an arbitrary rejection.
 *
 * tesseract.js's browser worker rejects `createWorker` with `event.message`,
 * which is `undefined` for an `ErrorEvent` that carries no message. Rendering
 * that value with `String()` produced the unhelpful `OCR runtime failed to
 * start: undefined`; this names the absence instead and still prints whatever
 * an object or string rejection did provide.
 */
export function errorDetail(error: unknown): string {
  if (error instanceof Error) {
    return error.message.trim() !== '' ? error.message : error.name;
  }
  if (typeof error === 'string') {
    return error.trim() !== '' ? error : 'the runtime reported no detail';
  }
  if (typeof error === 'object' && error !== null) {
    const record = error as { message?: unknown; type?: unknown };
    if (typeof record.message === 'string' && record.message.trim() !== '') return record.message;
    if (typeof record.type === 'string' && record.type.trim() !== '') {
      return `${record.type} event with no message`;
    }
    try {
      const json = JSON.stringify(error);
      if (typeof json === 'string' && json !== '{}') return json;
      if (json === '{}') return 'the runtime reported no detail';
    } catch {
      return 'an unprintable error value';
    }
  }
  if (error === undefined) return 'the runtime reported no detail';
  return String(error);
}
