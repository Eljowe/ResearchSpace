/**
 * URL import pre-flight (contracts `importUrlPayloadSchema`).
 *
 * The IPC boundary is mocked, so the tests prove the renderer's own checks:
 * a pre-signed publisher asset URL longer than the old 2 KiB cap reaches
 * `import_url` unchanged, and only an over-long or non-https URL is refused
 * before any request.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { invokeMock, isTauriRuntimeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  isTauriRuntimeMock: vi.fn(),
}));

vi.mock('../../../src/services/ipc', () => ({
  invoke: invokeMock,
  isTauriRuntime: isTauriRuntimeMock,
}));

import { MAX_IMPORT_URL_LENGTH, IpcError } from '../../../src/services/contracts';
import { importFromUrl } from '../../../src/services/urlImport';

/** A ScienceDirect pre-signed asset URL prefix, before its token and signature. */
const ASSET_URL_PREFIX =
  'https://pdf.sciencedirectassets.com/271508/1-s2.0-S0000000000X00000/1-s2.0-main.pdf?session=abc&signature=def&';

function httpsUrlOfLength(length: number): string {
  return ASSET_URL_PREFIX + 'x'.repeat(length - ASSET_URL_PREFIX.length);
}

const PDF_RESULT = { kind: 'pdf', sourceId: 'src-1', status: 'imported' } as const;

describe('importFromUrl pre-flight', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    isTauriRuntimeMock.mockReset();
    isTauriRuntimeMock.mockReturnValue(true);
    invokeMock.mockResolvedValue(PDF_RESULT);
  });

  it('accepts a 2,189-character signed asset URL and sends it to import_url', async () => {
    const url = httpsUrlOfLength(2189);

    await expect(importFromUrl(url)).resolves.toEqual(PDF_RESULT);
    expect(invokeMock).toHaveBeenCalledWith('import_url', { url });
  });

  it('accepts a URL just under the 8,192-character cap', async () => {
    const url = httpsUrlOfLength(MAX_IMPORT_URL_LENGTH - 1);

    await expect(importFromUrl(url)).resolves.toEqual(PDF_RESULT);
    expect(invokeMock).toHaveBeenCalledWith('import_url', { url });
  });

  it('rejects a URL over the cap with an actionable message and no request', async () => {
    const url = httpsUrlOfLength(MAX_IMPORT_URL_LENGTH + 1);

    const error: unknown = await importFromUrl(url).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(IpcError);
    expect(error).toMatchObject({
      code: 'E_VALIDATION',
      message:
        'That link is too long to import (over 8,192 characters). Download the PDF and import the file instead.',
    });
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it('still rejects http:// and empty URLs before the runtime check', async () => {
    for (const url of ['http://example.test/a.pdf', '']) {
      await expect(importFromUrl(url), url).rejects.toMatchObject({ code: 'E_VALIDATION' });
    }
    expect(invokeMock).not.toHaveBeenCalled();
  });
});
