/**
 * Local runtime contracts and service (`services/localRuntime`).
 *
 * The Rust side publishes one state shape from three no-argument commands; the
 * install runs in the background and the caller polls. These tests pin the
 * schema's phase set and byte bounds, and the browser fixtures the setup UI will
 * see in `npm run dev`, including the honest "desktop app needed" failure.
 */

import { afterEach, describe, expect, expectTypeOf, it } from 'vitest';
import {
  IpcError,
  LOCAL_MODEL_PHASES,
  LOCAL_RUNTIME_PHASES,
  LOCAL_SERVICE_MODES,
  localModelPullPayloadSchema,
  localModelStateSchema,
  localRuntimeStateSchema,
  localServiceStatusSchema,
  type LocalModelState,
  type LocalRuntimeState,
  type LocalServiceStatus,
} from '../../../src/services/contracts';
import { registerCommand, resetCommandRegistry } from '../../../src/services/ipcRegistry';
import {
  cancelLocalModelPull,
  cancelLocalRuntime,
  getLocalModelState,
  getLocalRuntimeState,
  getLocalServiceStatus,
  installLocalRuntime,
  pullLocalModel,
  startLocalService,
  stopLocalService,
} from '../../../src/services/localRuntime';

afterEach(() => {
  resetCommandRegistry();
});

describe('localRuntimeStateSchema', () => {
  it('accepts every phase the worker can report', () => {
    const states: ReadonlyArray<LocalRuntimeState> = LOCAL_RUNTIME_PHASES.map((phase) => ({
      phase,
      completed: 0,
      total: 0,
      archiveBytes: 187_626_746,
    }));

    for (const state of states) {
      const parsed = localRuntimeStateSchema.safeParse(state);
      expect(parsed.success, state.phase).toBe(true);
    }
  });

  it('accepts in-flight byte counts and the optional message and version', () => {
    const downloading = localRuntimeStateSchema.parse({
      phase: 'downloading',
      completed: 512,
      total: 1_618_522_644,
      archiveBytes: 1_618_522_644,
    });
    expect(downloading).toEqual({
      phase: 'downloading',
      completed: 512,
      total: 1_618_522_644,
      archiveBytes: 1_618_522_644,
    });

    const ready = localRuntimeStateSchema.parse({
      phase: 'ready',
      completed: 0,
      total: 0,
      archiveBytes: 187_626_746,
      version: '0.40.17',
    });
    expect(ready.archiveBytes).toBe(187_626_746);
    expect(ready.version).toBe('0.40.17');

    const failed = localRuntimeStateSchema.parse({
      phase: 'failed',
      completed: 0,
      total: 0,
      archiveBytes: 0,
      message: 'The local model runtime could not be downloaded.',
    });
    expect(failed.message).toBe('The local model runtime could not be downloaded.');
  });

  it('leaves message and version undefined when the worker omits them', () => {
    const parsed = localRuntimeStateSchema.parse({
      phase: 'cancelled',
      completed: 0,
      total: 0,
      archiveBytes: 0,
    });

    expect(parsed.message).toBeUndefined();
    expect(parsed.version).toBeUndefined();
  });

  it('requires the pinned archive size', () => {
    expect(
      localRuntimeStateSchema.safeParse({ phase: 'idle', completed: 0, total: 0 }).success,
    ).toBe(false);
    expect(
      localRuntimeStateSchema.safeParse({ phase: 'idle', completed: 0, total: 0, archiveBytes: -1 })
        .success,
    ).toBe(false);
  });

  it('rejects a negative byte count and a non-integer byte count', () => {
    expect(
      localRuntimeStateSchema.safeParse({
        phase: 'downloading',
        completed: -1,
        total: 10,
        archiveBytes: 0,
      }).success,
    ).toBe(false);
    expect(
      localRuntimeStateSchema.safeParse({
        phase: 'downloading',
        completed: 0,
        total: -1,
        archiveBytes: 0,
      }).success,
    ).toBe(false);
    expect(
      localRuntimeStateSchema.safeParse({
        phase: 'downloading',
        completed: 0.5,
        total: 10,
        archiveBytes: 0,
      }).success,
    ).toBe(false);
  });

  it('rejects an unknown phase', () => {
    expect(
      localRuntimeStateSchema.safeParse({
        phase: 'installing',
        completed: 0,
        total: 0,
        archiveBytes: 0,
      }).success,
    ).toBe(false);
  });
});

describe('localRuntime service in browser mode', () => {
  it('reports the idle fixture from state and cancel', async () => {
    await expect(getLocalRuntimeState()).resolves.toEqual({
      phase: 'idle',
      completed: 0,
      total: 0,
      archiveBytes: 0,
    });
    await expect(cancelLocalRuntime()).resolves.toEqual({
      phase: 'idle',
      completed: 0,
      total: 0,
      archiveBytes: 0,
    });
  });

  it('answers install with the desktop-app failure instead of pretending', async () => {
    const state = await installLocalRuntime();

    expect(state.phase).toBe('failed');
    expect(state.message).toBe('Local models need the desktop app.');
    expect(state.archiveBytes).toBe(0);
    expect(state.version).toBeUndefined();
    expectTypeOf(state).toEqualTypeOf<LocalRuntimeState>();
  });
});

describe('localServiceStatusSchema', () => {
  it('accepts every service mode', () => {
    const statuses: ReadonlyArray<LocalServiceStatus> = LOCAL_SERVICE_MODES.map((mode) => ({
      mode,
      endpoint: mode === 'notInstalled' ? '' : 'http://127.0.0.1:11434',
      running: mode !== 'notInstalled',
      models: [],
    }));

    for (const status of statuses) {
      const parsed = localServiceStatusSchema.safeParse(status);
      expect(parsed.success, status.mode).toBe(true);
    }
  });

  it('accepts notInstalled with an empty endpoint and no version', () => {
    const parsed = localServiceStatusSchema.parse({
      mode: 'notInstalled',
      endpoint: '',
      running: false,
      models: [],
    });

    expect(parsed.endpoint).toBe('');
    expect(parsed.version).toBeUndefined();
  });

  it('leaves a managed version optional and keeps it when present', () => {
    const base = {
      mode: 'managed' as const,
      endpoint: 'http://127.0.0.1:11434',
      running: true,
      models: ['qwen3:4b'],
    };

    expect(localServiceStatusSchema.parse(base).version).toBeUndefined();
    expect(localServiceStatusSchema.parse({ ...base, version: '0.40.17' }).version).toBe('0.40.17');
  });
});

describe('localModelStateSchema', () => {
  it('accepts every model phase and leaves idle without a model tag', () => {
    const states: ReadonlyArray<LocalModelState> = LOCAL_MODEL_PHASES.map((phase) => ({
      phase,
      model: phase === 'idle' ? '' : 'qwen3:4b',
      completed: 0,
      total: 0,
    }));

    for (const state of states) {
      const parsed = localModelStateSchema.safeParse(state);
      expect(parsed.success, state.phase).toBe(true);
    }

    const idle = localModelStateSchema.parse({
      phase: 'idle',
      model: '',
      completed: 0,
      total: 0,
    });
    expect(idle.model).toBe('');
  });

  it('accepts in-flight byte counts on a pull', () => {
    const pulling = localModelStateSchema.parse({
      phase: 'pulling',
      model: 'qwen3:4b',
      completed: 512,
      total: 2_500_000_000,
    });

    expect(pulling).toEqual({
      phase: 'pulling',
      model: 'qwen3:4b',
      completed: 512,
      total: 2_500_000_000,
    });
  });

  it('accepts the failure message and leaves it undefined elsewhere', () => {
    const failed = localModelStateSchema.parse({
      phase: 'failed',
      model: 'qwen3:4b',
      completed: 0,
      total: 0,
      message: 'The model could not be downloaded.',
    });
    expect(failed.message).toBe('The model could not be downloaded.');

    const ready = localModelStateSchema.parse({
      phase: 'ready',
      model: 'qwen3:4b',
      completed: 0,
      total: 0,
    });
    expect(ready.message).toBeUndefined();
  });

  it('rejects an unknown phase', () => {
    expect(
      localModelStateSchema.safeParse({
        phase: 'downloading',
        model: 'qwen3:4b',
        completed: 0,
        total: 0,
      }).success,
    ).toBe(false);
  });

  it('rejects negative and non-integer byte counts', () => {
    expect(
      localModelStateSchema.safeParse({
        phase: 'pulling',
        model: 'qwen3:4b',
        completed: -1,
        total: 10,
      }).success,
    ).toBe(false);
    expect(
      localModelStateSchema.safeParse({
        phase: 'pulling',
        model: 'qwen3:4b',
        completed: 0,
        total: -1,
      }).success,
    ).toBe(false);
    expect(
      localModelStateSchema.safeParse({
        phase: 'pulling',
        model: 'qwen3:4b',
        completed: 0.5,
        total: 10,
      }).success,
    ).toBe(false);
  });

  it('rejects a pull payload whose model tag contains a space', () => {
    expect(localModelPullPayloadSchema.safeParse({ model: 'bad model' }).success).toBe(false);
    expect(localModelPullPayloadSchema.safeParse({ model: 'qwen3:4b' }).success).toBe(true);
  });
});

describe('local service and model pull in browser mode', () => {
  const notInstalled: LocalServiceStatus = {
    mode: 'notInstalled',
    endpoint: '',
    running: false,
    models: [],
  };

  const idle: LocalModelState = { phase: 'idle', model: '', completed: 0, total: 0 };

  it('reports the notInstalled local service from status, start and stop', async () => {
    await expect(getLocalServiceStatus()).resolves.toEqual(notInstalled);
    await expect(startLocalService()).resolves.toEqual(notInstalled);
    await expect(stopLocalService()).resolves.toEqual(notInstalled);
  });

  it('reports the idle model state from state and cancel', async () => {
    await expect(getLocalModelState()).resolves.toEqual(idle);
    await expect(cancelLocalModelPull()).resolves.toEqual(idle);
  });

  it('answers a pull with the desktop-app failure and echoes the model', async () => {
    const state = await pullLocalModel('qwen3:4b');

    expect(state.phase).toBe('failed');
    expect(state.model).toBe('qwen3:4b');
    expect(state.message).toBe('Local models need the desktop app.');
    expectTypeOf(state).toEqualTypeOf<LocalModelState>();
  });

  it('rejects a malformed model tag before invoking the command', async () => {
    const calls: unknown[] = [];
    registerCommand('local_model_pull', (payload) => {
      calls.push(payload);
      return idle;
    });

    const error = await pullLocalModel('bad model').catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(IpcError);
    expect(error).toMatchObject({ code: 'E_VALIDATION' });
    expect(calls).toEqual([]);
  });
});
