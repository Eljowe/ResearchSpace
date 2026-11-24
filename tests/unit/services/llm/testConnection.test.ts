/**
 * The Settings → Providers connection test (`services/llm/testConnection`).
 *
 * Everything is injected: settings, key reader, resolver and clock. No network
 * and no waiting; the only timer is the 20 s abort, which these cases clear.
 */

import { describe, expect, it, vi } from 'vitest';
import { IpcError, type LlmSettings } from '../../../../src/services/contracts';
import { LlmProviderError } from '../../../../src/services/llm/errors';
import type { CompletionRequest, LlmProvider } from '../../../../src/services/llm/provider';
import {
  MISSING_KEY_MESSAGE,
  type BriefProviderResolution,
} from '../../../../src/services/llm/selection';
import {
  MOCK_CONNECTION_DETAIL,
  testConnection,
} from '../../../../src/services/llm/testConnection';

function settings(overrides: Partial<LlmSettings> = {}): LlmSettings {
  return {
    provider: 'mock',
    model: '',
    baseUrl: '',
    monthlyBudgetUsd: 0,
    promptVersion: 'brief@5',
    ...overrides,
  };
}

const unused = async (): Promise<never> => {
  throw new Error('the connection test must not call this method');
};

function fakeProvider(complete: LlmProvider['complete']): LlmProvider {
  return {
    id: 'anthropic',
    label: 'Anthropic',
    summarise: unused,
    chat: unused,
    complete,
  };
}

function providerResolution(
  provider: LlmProvider,
  model = 'claude-haiku-4-5',
): BriefProviderResolution {
  return { kind: 'provider', id: 'anthropic', label: 'Anthropic', model, provider };
}

describe('testConnection', () => {
  it('answers from the mock without reading a key or a provider', async () => {
    const getKey = vi.fn(async () => 'unused');

    const outcome = await testConnection({
      getSettings: async () => settings({ provider: 'mock' }),
      getKey,
    });

    expect(outcome).toEqual({
      status: 'ok',
      provider: 'mock',
      model: 'mock',
      latencyMs: 0,
      detail: MOCK_CONNECTION_DETAIL,
    });
    expect(getKey).not.toHaveBeenCalled();
  });

  it('times one successful completion and reports the latency', async () => {
    const complete = vi.fn(async (_request: CompletionRequest) => ({
      text: 'ok',
      finishReason: 'stop' as const,
    }));
    const times = [1_000, 1_120];
    const now = vi.fn(() => times.shift() ?? 1_120);

    const outcome = await testConnection({
      getSettings: async () => settings({ provider: 'anthropic', model: 'claude-haiku-4-5' }),
      getKey: async () => 'sk-ant-test',
      resolve: async () => providerResolution(fakeProvider(complete)),
      now,
    });

    expect(outcome).toEqual({
      status: 'ok',
      provider: 'anthropic',
      model: 'claude-haiku-4-5',
      latencyMs: 120,
      detail: 'Answered in 120 ms.',
    });
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('sends a single 8-token request at temperature 0 with an abort signal', async () => {
    const complete = vi.fn(async (_request: CompletionRequest) => ({ text: 'ok' }));

    await testConnection({
      getSettings: async () => settings({ provider: 'anthropic' }),
      getKey: async () => 'sk-ant-test',
      resolve: async () => providerResolution(fakeProvider(complete)),
    });

    expect(complete).toHaveBeenCalledTimes(1);
    const request = complete.mock.calls[0]?.[0];
    expect(request?.maxOutputTokens).toBe(8);
    expect(request?.temperature).toBe(0);
    expect(request?.user).toBe('Reply with the single word ok.');
    expect(request?.signal).toBeInstanceOf(AbortSignal);
  });

  it('treats a truncated answer as success because connectivity is the question', async () => {
    const complete = vi.fn(async () => ({ text: 'o', finishReason: 'length' as const }));

    const outcome = await testConnection({
      getSettings: async () => settings({ provider: 'anthropic' }),
      getKey: async () => 'sk-ant-test',
      resolve: async () => providerResolution(fakeProvider(complete)),
    });

    expect(outcome.status).toBe('ok');
  });

  it('reports a missing key as E_LLM_AUTH without calling a provider', async () => {
    const outcome = await testConnection({
      getSettings: async () => settings({ provider: 'anthropic', model: 'claude-sonnet-4-6' }),
      getKey: async () => {
        throw new IpcError({ code: 'E_NOT_FOUND', message: 'No key is stored for anthropic.' });
      },
    });

    expect(outcome).toEqual({
      status: 'failed',
      code: 'E_LLM_AUTH',
      message: MISSING_KEY_MESSAGE,
    });
  });

  it('maps a provider error to its code and message', async () => {
    const complete = vi.fn(async () => {
      throw new LlmProviderError('E_LLM_AUTH', 'The API key was rejected.');
    });

    const outcome = await testConnection({
      getSettings: async () => settings({ provider: 'anthropic' }),
      getKey: async () => 'sk-ant-test',
      resolve: async () => providerResolution(fakeProvider(complete)),
    });

    expect(outcome).toEqual({
      status: 'failed',
      code: 'E_LLM_AUTH',
      message: 'The API key was rejected.',
    });
  });

  it('maps an unknown failure to E_INTERNAL with its message', async () => {
    const complete = vi.fn(async () => {
      throw new Error('socket closed');
    });

    const outcome = await testConnection({
      getSettings: async () => settings({ provider: 'anthropic' }),
      getKey: async () => 'sk-ant-test',
      resolve: async () => providerResolution(fakeProvider(complete)),
    });

    expect(outcome).toEqual({
      status: 'failed',
      code: 'E_INTERNAL',
      message: 'socket closed',
    });
  });
});
