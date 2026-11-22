import { describe, expect, it, vi } from 'vitest';
import { IpcError } from '../../../../src/services/contracts';
import { MISSING_KEY_MESSAGE, resolveBriefProvider } from '../../../../src/services/llm/selection';

describe('resolveBriefProvider', () => {
  it('keeps mock selected without reading a key', async () => {
    const getKey = vi.fn(async () => 'unused');

    const resolution = await resolveBriefProvider({
      settings: { provider: 'mock', model: '' },
      getKey,
    });

    expect(resolution).toEqual({ kind: 'mock' });
    expect(getKey).not.toHaveBeenCalled();
  });

  it('returns the configured provider, model and keyed instance', async () => {
    const resolution = await resolveBriefProvider({
      settings: { provider: 'anthropic', model: 'claude-haiku-4-5' },
      getKey: async () => 'sk-ant-test',
    });

    expect(resolution.kind).toBe('provider');
    if (resolution.kind !== 'provider') throw new Error('expected a network provider');
    expect(resolution.id).toBe('anthropic');
    expect(resolution.label).toBe('Anthropic');
    expect(resolution.model).toBe('claude-haiku-4-5');
    expect(resolution.provider.id).toBe('anthropic');
  });

  it('uses the provider default when the stored model is blank', async () => {
    const resolution = await resolveBriefProvider({
      settings: { provider: 'anthropic', model: '   ' },
      getKey: async () => 'sk-ant-test',
    });

    expect(resolution.kind).toBe('provider');
    if (resolution.kind !== 'provider') throw new Error('expected a network provider');
    expect(resolution.model).toBe('claude-sonnet-4-6');
  });

  it('resolves a keyless local provider without reading a key', async () => {
    const getKey = vi.fn(async () => 'unused');

    const resolution = await resolveBriefProvider({
      settings: { provider: 'ollama', model: '' },
      getKey,
    });

    expect(resolution.kind).toBe('provider');
    if (resolution.kind !== 'provider') throw new Error('expected a local provider');
    expect(resolution.id).toBe('ollama');
    expect(resolution.label).toBe('Local (Ollama)');
    expect(resolution.model).toBe('qwen3:4b');
    expect(resolution.provider.id).toBe('ollama');
    expect(getKey).not.toHaveBeenCalled();
  });

  it('reports a missing key as unavailable with the Settings copy, never a provider', async () => {
    const getKey = async (): Promise<string> => {
      throw new IpcError({ code: 'E_NOT_FOUND', message: 'No key is stored for anthropic.' });
    };

    const resolution = await resolveBriefProvider({
      settings: { provider: 'anthropic', model: 'claude-sonnet-4-6' },
      getKey,
    });

    expect(resolution).toMatchObject({
      kind: 'unavailable',
      code: 'E_LLM_AUTH',
      reason: MISSING_KEY_MESSAGE,
    });
    expect(resolution).not.toHaveProperty('provider');
    expect(MISSING_KEY_MESSAGE).toContain('Settings → Providers');
  });

  it('treats an empty stored key as unavailable without falling back to mock', async () => {
    const resolution = await resolveBriefProvider({
      settings: { provider: 'google', model: '' },
      getKey: async () => '   ',
    });

    expect(resolution.kind).toBe('unavailable');
    if (resolution.kind !== 'unavailable') throw new Error('expected an unavailable provider');
    expect(resolution.code).toBe('E_LLM_AUTH');
    expect(resolution.reason).toBe(MISSING_KEY_MESSAGE);
  });
});
