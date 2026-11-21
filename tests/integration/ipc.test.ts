import { afterEach, describe, expect, it } from 'vitest';
import {
  appInfoSchema,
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
