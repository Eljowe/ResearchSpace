import { describe, expect, it } from 'vitest';
import {
  decodeScrollMemory,
  encodeScrollMemory,
  type ReaderScrollMemory,
} from '../../../src/lib/readerViewport';

describe('reader scroll memory', () => {
  it('round-trips page, scale and scrollTop', () => {
    const memory: ReaderScrollMemory = { page: 4, scale: 1.25, scrollTop: 1234.5 };
    expect(decodeScrollMemory(encodeScrollMemory(memory))).toEqual(memory);
  });

  it('round-trips the scale bounds', () => {
    expect(decodeScrollMemory(encodeScrollMemory({ page: 1, scale: 0.5, scrollTop: 0 }))).toEqual({
      page: 1,
      scale: 0.5,
      scrollTop: 0,
    });
    expect(decodeScrollMemory(encodeScrollMemory({ page: 9, scale: 4, scrollTop: 10 }))).toEqual({
      page: 9,
      scale: 4,
      scrollTop: 10,
    });
  });

  it('writes a version tag', () => {
    const encoded = encodeScrollMemory({ page: 2, scale: 1, scrollTop: 50 });
    const parsed: unknown = JSON.parse(encoded);
    expect(parsed).toMatchObject({ version: 1, page: 2, scale: 1, scrollTop: 50 });
  });

  it('clamps out-of-range values before encoding', () => {
    const encoded = encodeScrollMemory({ page: 0, scale: 9, scrollTop: -5 });
    expect(decodeScrollMemory(encoded)).toEqual({ page: 1, scale: 4, scrollTop: 0 });
    expect(decodeScrollMemory(encodeScrollMemory({ page: 2.9, scale: 1, scrollTop: 1 }))).toEqual({
      page: 2,
      scale: 1,
      scrollTop: 1,
    });
  });

  it.each([
    null,
    undefined,
    '',
    'not json',
    '{}',
    '[]',
    '{"version":2,"page":1,"scale":1,"scrollTop":0}',
    '{"version":1,"page":0,"scale":1,"scrollTop":0}',
    '{"version":1,"page":1.5,"scale":1,"scrollTop":0}',
    '{"version":1,"page":1,"scale":0.4,"scrollTop":0}',
    '{"version":1,"page":1,"scale":4.1,"scrollTop":0}',
    '{"version":1,"page":1,"scale":1,"scrollTop":-1}',
    '{"version":1,"page":1,"scale":1,"scrollTop":0,"extra":true}',
  ])('rejects malformed persisted value %s', (raw) => {
    expect(decodeScrollMemory(raw as string | null | undefined)).toBeNull();
  });
});
