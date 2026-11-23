import { afterEach, describe, expect, it } from 'vitest';
import {
  appInfoSchema,
  extractionCacheReadSchema,
  IpcError,
  parseCommandResult,
  type AppInfo,
} from '../../src/services/contracts';
import { appInfo, invoke } from '../../src/services/ipc';
import {
  APP_INFO_FIXTURE,
  dispatchCommand,
  registerCommand,
  resetCommandRegistry,
} from '../../src/services/ipcRegistry';

async function captureError(promise: Promise<unknown>): Promise<IpcError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof IpcError) return error;
    throw error;
  }
  throw new Error('Expected the IPC call to reject.');
}

afterEach(() => {
  resetCommandRegistry();
});

describe('typed IPC', () => {
  it('rejects an unknown command with E_NOT_FOUND in registry mode', async () => {
    const error = await captureError(dispatchCommand('sources_list'));

    expect(error).toBeInstanceOf(IpcError);
    expect(error.code).toBe('E_NOT_FOUND');
    expect(error.message).toContain('sources_list');
  });

  it('round-trips app_info through the registry', async () => {
    const info = await invoke<AppInfo>('app_info');

    expect(info).toEqual(APP_INFO_FIXTURE);
    expect(appInfoSchema.safeParse(info).success).toBe(true);
  });

  it('fails a malformed mock payload with a typed E_INTERNAL error', async () => {
    registerCommand('app_info', () => ({ version: 42, platform: 'browser' }));

    const error = await captureError(appInfo());

    expect(error).toBeInstanceOf(IpcError);
    expect(error.code).toBe('E_INTERNAL');
    expect(error.message).toContain('does not match its contract');
    expect(error.details).toMatchObject({ issues: expect.any(Array) });
  });

  it('maps an error object with an unknown code to E_INTERNAL', async () => {
    registerCommand('app_info', () => {
      throw { code: 'E_FLATLINE', message: 'Not a contract error.' };
    });

    const error = await captureError(appInfo());

    expect(error.code).toBe('E_INTERNAL');
    expect(error.details).toEqual({ received: 'object' });
  });

  it('reports a missing response contract instead of trusting the payload', async () => {
    registerCommand('app_info_v2', () => ({ version: '0.1.0' }));

    const error = await captureError(invoke('app_info_v2'));

    expect(error.code).toBe('E_INTERNAL');
    expect(error.message).toContain('No response contract');
  });

  it('parses a valid payload and keeps schema failures typed', () => {
    expect(parseCommandResult(appInfoSchema, APP_INFO_FIXTURE)).toEqual(APP_INFO_FIXTURE);

    try {
      parseCommandResult(appInfoSchema, null);
      throw new Error('Expected the parse to throw.');
    } catch (error) {
      expect(error).toBeInstanceOf(IpcError);
      if (error instanceof IpcError) {
        expect(error.code).toBe('E_INTERNAL');
      }
    }
  });
});

describe('the browser extraction cache fixture (M8-02)', () => {
  const args = { sourceId: 'src-cache', extractorVersion: 'pdfjs-dist@5.v1' };
  const text = {
    extractorVersion: 'pdfjs-dist@5.v1',
    docText: 'hello',
    pages: [{ page: 1, charStart: 0, charEnd: 5 }],
    warnings: [],
  };
  const layout = { pageCount: 1, pages: [{ page: 1, width: 10, height: 10 }], items: [] };

  it('misses, then hits what was written in this session', async () => {
    const miss = await invoke('extraction_cache_read', args);
    expect(miss).toEqual({ state: 'miss', reason: 'not-found' });

    const written = await invoke<{ extractHash: string }>('extraction_cache_write', {
      ...args,
      text,
      layout,
    });
    expect(written.extractHash).toMatch(/^[a-f0-9]{64}$/);

    const hit = extractionCacheReadSchema.parse(await invoke('extraction_cache_read', args));
    expect(hit).toEqual({ state: 'hit', extractHash: written.extractHash, text, layout });
  });

  it('rejects a fixture payload that fails the contract instead of returning it', async () => {
    registerCommand('extraction_cache_read', () => ({ state: 'hit', extractHash: 'abc' }));

    const error = await captureError(invoke('extraction_cache_read', args));

    expect(error).toBeInstanceOf(IpcError);
    expect(error.code).toBe('E_INTERNAL');
    expect(error.message).toContain('does not match its contract');
  });
});
