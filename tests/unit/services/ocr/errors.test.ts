/**
 * `errorDetail` renders whatever a rejection carried (BL-OCR).
 *
 * tesseract.js's browser worker rejects with `event.message`, which is
 * `undefined` for an `ErrorEvent` with no message. The old `String()` fallback
 * turned that into "OCR runtime failed to start: undefined"; these cases pin a
 * readable detail for each shape the runtime can hand over.
 */

import { describe, expect, it } from 'vitest';
import { errorDetail, OcrError } from '../../../../src/services/ocr/errors';

const circular: Record<string, unknown> = {};
circular.self = circular;

describe('errorDetail', () => {
  it.each([
    { name: 'an Error with a message', error: new Error('boom'), expected: 'boom' },
    {
      name: 'an OcrError',
      error: new OcrError('E_OCR_ASSET', 'asset missing'),
      expected: 'asset missing',
    },
    {
      name: 'an Error with no message',
      error: Object.assign(new Error(''), { name: 'Error' }),
      expected: 'Error',
    },
    { name: 'a plain string', error: 'plain failure', expected: 'plain failure' },
    { name: 'a blank string', error: '   ', expected: 'the runtime reported no detail' },
    {
      name: 'a record with a message',
      error: { message: 'event message' },
      expected: 'event message',
    },
    {
      name: 'an ErrorEvent-like record with no message',
      error: { type: 'error' },
      expected: 'error event with no message',
    },
    { name: 'an empty record', error: {}, expected: 'the runtime reported no detail' },
    { name: 'undefined', error: undefined, expected: 'the runtime reported no detail' },
    { name: 'a number', error: 42, expected: '42' },
    { name: 'a circular record', error: circular, expected: 'an unprintable error value' },
  ])('renders $name', ({ error, expected }) => {
    expect(errorDetail(error)).toBe(expected);
  });

  it('never renders an absent value as "undefined"', () => {
    for (const error of [undefined, { type: 'error' }, {}]) {
      expect(errorDetail(error)).not.toContain('undefined');
    }
  });
});
