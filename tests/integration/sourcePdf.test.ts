import { describe, expect, it } from 'vitest';
import {
  IpcError,
  sourcePdfReadPayloadSchema,
  sourcePdfReadResultSchema,
  type SourcePdfReadResult,
} from '../../src/services/contracts';
import { dispatchCommand } from '../../src/services/ipcRegistry';
import { readSourcePdf } from '../../src/services/sources';
import { createBrowserByteStore } from '../../src/services/store';

const ABC = new TextEncoder().encode('abc');
const ABC_BASE64 = 'YWJj';
/** NIST vector: SHA-256("abc"). */
const ABC_SHA256 = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
const STORED_ID = '0192f3a1-7c4b-7d2e-9f00-1a2b3c4d5e6f';
const MISSING_ID = '0192f3a1-7c4b-7d2e-9f00-1a2b3c4d5e70';

describe('source_pdf_read contracts', () => {
  it('accepts a payload and trims the id', () => {
    expect(sourcePdfReadPayloadSchema.parse({ sourceId: ' src-1 ' })).toEqual({
      sourceId: 'src-1',
    });
  });

  it.each([{}, { sourceId: '' }, { sourceId: '   ' }, { sourceId: 42 }])(
    'rejects an invalid payload: %j',
    (payload) => {
      expect(sourcePdfReadPayloadSchema.safeParse(payload).success).toBe(false);
    },
  );

  it('parses the wire result and rejects a malformed hash or size', () => {
    const result: SourcePdfReadResult = {
      bytesBase64: ABC_BASE64,
      sha256: ABC_SHA256,
      bytes: ABC.length,
    };
    expect(sourcePdfReadResultSchema.parse(result)).toEqual(result);

    expect(sourcePdfReadResultSchema.safeParse({ ...result, sha256: 'abc' }).success).toBe(false);
    expect(
      sourcePdfReadResultSchema.safeParse({ ...result, sha256: ABC_SHA256.toUpperCase() }).success,
    ).toBe(false);
    expect(sourcePdfReadResultSchema.safeParse({ ...result, bytes: 0 }).success).toBe(false);
    expect(sourcePdfReadResultSchema.safeParse({ ...result, bytes: 1.5 }).success).toBe(false);
    expect(sourcePdfReadResultSchema.safeParse({ ...result, bytesBase64: undefined }).success).toBe(
      false,
    );
  });
});

describe('readSourcePdf', () => {
  it('reads bytes dropped in this session and derives their recorded hash', async () => {
    await createBrowserByteStore().write(STORED_ID, ABC);

    const pdf = await readSourcePdf(STORED_ID);

    expect(pdf.bytes).toEqual(ABC);
    expect(pdf.sha256).toBe(ABC_SHA256);
  });

  it('returns E_NOT_FOUND for a library file the browser cannot address', async () => {
    const promise = readSourcePdf(MISSING_ID);

    await expect(promise).rejects.toBeInstanceOf(IpcError);
    await expect(readSourcePdf(MISSING_ID)).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
  });

  it('rejects a blank id before touching the byte store', async () => {
    await expect(readSourcePdf('  ')).rejects.toMatchObject({ code: 'E_VALIDATION' });
  });
});

describe('source_pdf_read browser fallback', () => {
  it('returns base64 whose decoded length matches the recorded size', async () => {
    await createBrowserByteStore().write(STORED_ID, ABC);

    const result = sourcePdfReadResultSchema.parse(
      await dispatchCommand('source_pdf_read', { sourceId: STORED_ID }),
    );

    expect(result.bytes).toBe(ABC.length);
    expect(result.bytesBase64).toBe(ABC_BASE64);
    expect(result.sha256).toBe(ABC_SHA256);
    expect(atob(result.bytesBase64)).toBe('abc');
  });

  it('rejects a missing byte store entry with the typed error', async () => {
    await expect(
      dispatchCommand('source_pdf_read', { sourceId: MISSING_ID }),
    ).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
  });

  it('reports a bad payload as E_VALIDATION', async () => {
    await expect(dispatchCommand('source_pdf_read', {})).rejects.toMatchObject({
      code: 'E_VALIDATION',
    });
  });
});
