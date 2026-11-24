import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  IpcError,
  KEY_PROVIDER_IDS,
  LLM_KEY_MAX_LENGTH,
  LLM_MODEL_MAX_LENGTH,
  LLM_PROVIDER_IDS,
  llmKeyProviderPayloadSchema,
  llmKeySetPayloadSchema,
  llmKeyStatusSchema,
  llmSettingsSchema,
  llmSettingsSetPayloadSchema,
  resultSchemaFor,
} from '../../src/services/contracts';
import type { CompletionRequest, ProviderId } from '../../src/services/llm/provider';
import {
  LlmProviderError,
  PROVIDERS,
  activeProvider,
  getProvider,
  listInstalledProviders,
} from '../../src/services/llm/registry';
import {
  DEFAULT_LLM_SETTINGS,
  deleteKey,
  getKeyStatus,
  getLlmSettings,
  resetBrowserLlmSettings,
  saveKey,
  saveLlmSettings,
} from '../../src/services/settings';

const completionRequest: CompletionRequest = {
  model: 'test-model',
  system: 'system',
  user: 'user',
  maxOutputTokens: 10,
  temperature: 0,
};

beforeEach(() => {
  resetBrowserLlmSettings();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('LLM settings contracts', () => {
  it('accepts the editable fields and rejects unknown providers', () => {
    expect(
      llmSettingsSetPayloadSchema.parse({
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
        monthlyBudgetUsd: 12.5,
      }),
    ).toEqual({
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      monthlyBudgetUsd: 12.5,
    });

    expect(
      llmSettingsSetPayloadSchema.safeParse({
        provider: 'huggingface',
        model: '',
        monthlyBudgetUsd: 0,
      }).success,
    ).toBe(false);
  });

  it.each([
    ['an overlong model id', { model: 'm'.repeat(LLM_MODEL_MAX_LENGTH + 1) }],
    ['a negative budget', { monthlyBudgetUsd: -0.01 }],
    ['a non-finite budget', { monthlyBudgetUsd: Number.POSITIVE_INFINITY }],
  ])('rejects %s', (_label, patch) => {
    expect(
      llmSettingsSetPayloadSchema.safeParse({
        provider: 'mock',
        model: '',
        monthlyBudgetUsd: 0,
        ...patch,
      }).success,
    ).toBe(false);
  });

  it('requires the promptVersion echo in the stored result', () => {
    const stored = {
      provider: 'mock',
      model: '',
      monthlyBudgetUsd: 0,
      promptVersion: 'brief@1',
    };

    expect(llmSettingsSchema.parse(stored)).toEqual(stored);
    expect(
      llmSettingsSchema.safeParse({ provider: 'mock', model: '', monthlyBudgetUsd: 0 }).success,
    ).toBe(false);
  });

  it('covers all six provider ids', () => {
    expect([...LLM_PROVIDER_IDS]).toEqual([
      'mock',
      'opencode',
      'anthropic',
      'openai',
      'google',
      'ollama',
    ]);
  });

  it('accepts an empty or https base URL and rejects anything else', () => {
    const base = { provider: 'opencode', model: '', monthlyBudgetUsd: 0 };

    expect(llmSettingsSetPayloadSchema.safeParse({ ...base, baseUrl: '' }).success).toBe(true);
    expect(
      llmSettingsSetPayloadSchema.safeParse({
        ...base,
        baseUrl: 'https://gateway.example/v1',
      }).success,
    ).toBe(true);
    expect(
      llmSettingsSetPayloadSchema.safeParse({
        ...base,
        baseUrl: 'http://gateway.example/v1',
      }).success,
    ).toBe(false);
    expect(
      llmSettingsSetPayloadSchema.safeParse({ ...base, baseUrl: 'gateway.example/v1' }).success,
    ).toBe(false);
  });

  it('requires the baseUrl field for opencode in stored settings', () => {
    const stored = {
      provider: 'opencode',
      model: '',
      monthlyBudgetUsd: 0,
      promptVersion: 'brief@1',
    };

    expect(llmSettingsSchema.safeParse(stored).success).toBe(false);
    expect(llmSettingsSchema.safeParse({ ...stored, baseUrl: '' }).success).toBe(true);
    expect(
      llmSettingsSchema.safeParse({
        ...stored,
        baseUrl: 'https://gateway.example/v1',
      }).success,
    ).toBe(true);
    expect(
      llmSettingsSchema.safeParse({
        provider: 'mock',
        model: '',
        monthlyBudgetUsd: 0,
        promptVersion: 'brief@1',
      }).success,
    ).toBe(true);
  });
});

describe('API key contracts', () => {
  it('accepts a key for every network provider and rejects the mock provider', () => {
    for (const provider of KEY_PROVIDER_IDS) {
      expect(llmKeySetPayloadSchema.parse({ provider, key: 'sk-test-1234' })).toEqual({
        provider,
        key: 'sk-test-1234',
      });
      expect(llmKeyProviderPayloadSchema.parse({ provider })).toEqual({ provider });
    }

    expect(llmKeySetPayloadSchema.safeParse({ provider: 'mock', key: 'sk-test' }).success).toBe(
      false,
    );
    expect(llmKeyProviderPayloadSchema.safeParse({ provider: 'mock' }).success).toBe(false);
  });

  it.each([
    ['an empty key', { provider: 'anthropic', key: '' }],
    ['an overlong key', { provider: 'anthropic', key: 'k'.repeat(LLM_KEY_MAX_LENGTH + 1) }],
    ['a missing provider', { key: 'sk-test' }],
  ])('rejects %s', (_label, payload) => {
    expect(llmKeySetPayloadSchema.safeParse(payload).success).toBe(false);
  });

  it('requires lastFour exactly when a key is present', () => {
    expect(llmKeyStatusSchema.parse({ present: false, lastFour: null })).toEqual({
      present: false,
      lastFour: null,
    });
    expect(llmKeyStatusSchema.parse({ present: true, lastFour: '1234' })).toEqual({
      present: true,
      lastFour: '1234',
    });

    expect(llmKeyStatusSchema.safeParse({ present: true, lastFour: null }).success).toBe(false);
    expect(llmKeyStatusSchema.safeParse({ present: false, lastFour: '1234' }).success).toBe(false);
    expect(llmKeyStatusSchema.safeParse({ present: true, lastFour: '12345' }).success).toBe(false);
  });

  it('registers a result schema for every key and settings command', () => {
    for (const command of [
      'llm_key_set',
      'llm_key_status',
      'llm_key_delete',
      'llm_settings_get',
      'llm_settings_set',
    ]) {
      expect(resultSchemaFor(command)).toBeDefined();
    }
  });
});

describe('provider registry resolution', () => {
  it('lists the six providers in settings order', () => {
    expect(PROVIDERS.map((provider) => provider.id)).toEqual([...LLM_PROVIDER_IDS]);
    expect(PROVIDERS.find((provider) => provider.id === 'mock')?.needsKey).toBe(false);
    for (const id of KEY_PROVIDER_IDS) {
      expect(PROVIDERS.find((provider) => provider.id === id)).toBeDefined();
    }
  });

  it('keeps the existing registry exports intact', () => {
    expect(listInstalledProviders().map((provider) => provider.id)).toEqual(['mock']);
    expect(getProvider('mock').label).toBe('Mock (offline fixtures)');
    expect(() => getProvider('anthropic')).toThrow(/not available/);
  });

  it('resolves mock to the existing provider singleton', () => {
    expect(activeProvider({ provider: 'mock' })).toBe(getProvider('mock'));
  });

  it('resolves opencode through the OpenAI-compatible provider', async () => {
    const provider = activeProvider({
      provider: 'opencode',
      baseUrl: '',
      model: 'glm-5.3',
      apiKey: 'sk-test-1234',
    });

    expect(provider.id).toBe('opencode');
    expect(provider.label).toContain('OpenCode');
    await expect(provider.complete(completionRequest)).rejects.toMatchObject({
      code: 'E_VALIDATION',
    });
  });

  it('fails opencode with E_LLM_AUTH when no key is configured', async () => {
    const provider = activeProvider({
      provider: 'opencode',
      baseUrl: 'https://gateway.example/v1',
      model: '',
      apiKey: '',
    });

    expect(provider.id).toBe('opencode');
    await expect(provider.complete(completionRequest)).rejects.toMatchObject({
      code: 'E_LLM_AUTH',
    });
  });

  it('resolves openai to a real transport on the fixed /v1 endpoint', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (input: string) => {
      urls.push(input);
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const provider = activeProvider({ provider: 'openai', apiKey: 'x', model: 'gpt-5' });
    expect(provider.id).toBe('openai');

    const result = await provider.complete(completionRequest);
    expect(result.text).toBe('pong');
    expect(urls).toHaveLength(1);
    expect(new URL(urls[0] ?? '').pathname).toBe('/v1/chat/completions');
  });

  it('resolves ollama to a real keyless provider backed by the local command', async () => {
    const provider = activeProvider({ provider: 'ollama' });

    expect(provider.id).toBe('ollama');
    expect(provider.label).toBe('Local (Ollama)');
    expect(provider.promptBudget).toEqual({
      sectionCharBudget: 2000,
      maxOutputTokens: 2500,
      contextTokens: 8_192,
    });

    // Browser mode: the `local_llm_complete` fixture reports `unsupported`, so
    // the failure names the desktop app rather than a key.
    const promise = provider.complete(completionRequest);
    await expect(promise).rejects.toBeInstanceOf(LlmProviderError);
    await expect(promise).rejects.toMatchObject({
      code: 'E_LLM_UPSTREAM',
      message: expect.stringContaining('desktop app'),
    });
  });

  it('resolves anthropic to the native provider and fails without a key', async () => {
    const provider = activeProvider({
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      apiKey: '',
    });

    expect(provider.id).toBe('anthropic');
    expect(provider.label).toBe('Anthropic');
    await expect(provider.complete(completionRequest)).rejects.toMatchObject({
      code: 'E_LLM_AUTH',
      message: expect.stringContaining('No API key'),
    });
  });

  it('resolves google to the Gemini compat transport and fails without a key', async () => {
    const provider = activeProvider({
      provider: 'google',
      model: 'gemini-2.5-flash',
      // Google has a fixed endpoint: a user base URL must not change the URL
      // or turn the first call into an E_VALIDATION.
      baseUrl: 'https://gateway.example/v1',
      apiKey: '',
    });

    expect(provider.id).toBe('google');
    expect(provider.label).toContain('Gemini');
    await expect(provider.complete(completionRequest)).rejects.toMatchObject({
      code: 'E_LLM_AUTH',
      message: expect.stringContaining('No API key'),
    });
  });

  it('rejects an unknown provider id with a typed E_VALIDATION error', () => {
    // Runtime-only input: the settings row is the authority, not the type.
    const unknown = 'huggingface' as ProviderId;

    expect(() => activeProvider({ provider: unknown })).toThrow(LlmProviderError);
    try {
      activeProvider({ provider: unknown });
      throw new Error('expected activeProvider to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(LlmProviderError);
      if (error instanceof LlmProviderError) {
        expect(error.code).toBe('E_VALIDATION');
      }
    }
  });
});

describe('browser-mode settings fallback', () => {
  it('starts from the documented defaults', async () => {
    await expect(getLlmSettings()).resolves.toEqual(DEFAULT_LLM_SETTINGS);
  });

  it('round-trips settings and echoes the prompt version', async () => {
    const stored = await saveLlmSettings({
      provider: 'openai',
      model: 'gpt-5',
      monthlyBudgetUsd: 15,
    });

    expect(stored).toEqual({
      provider: 'openai',
      model: 'gpt-5',
      baseUrl: '',
      monthlyBudgetUsd: 15,
      promptVersion: DEFAULT_LLM_SETTINGS.promptVersion,
    });
    await expect(getLlmSettings()).resolves.toEqual(stored);
  });

  it('persists the base URL with the selected provider', async () => {
    const stored = await saveLlmSettings({
      provider: 'opencode',
      model: 'glm-5.3',
      baseUrl: 'https://gateway.example/v1',
      monthlyBudgetUsd: 5,
    });

    expect(stored.baseUrl).toBe('https://gateway.example/v1');
    await expect(getLlmSettings()).resolves.toEqual(stored);

    await expect(
      saveLlmSettings({
        provider: 'opencode',
        model: 'glm-5.3',
        baseUrl: 'http://gateway.example/v1',
        monthlyBudgetUsd: 5,
      }),
    ).rejects.toMatchObject({ code: 'E_VALIDATION' });
  });

  it('rejects invalid settings before storing them', async () => {
    await expect(
      saveLlmSettings({ provider: 'mock', model: '', monthlyBudgetUsd: -1 }),
    ).rejects.toMatchObject({ code: 'E_VALIDATION' });

    await expect(getLlmSettings()).resolves.toEqual(DEFAULT_LLM_SETTINGS);
  });
});

describe('browser-mode key map', () => {
  it('starts absent, saves, reports the tail, and deletes', async () => {
    await expect(getKeyStatus('anthropic')).resolves.toEqual({ present: false, lastFour: null });

    const secret = 'sk-ant-api03-super-secret-1234';
    const saved = await saveKey('anthropic', secret);
    expect(saved).toEqual({ present: true, lastFour: '1234' });
    await expect(getKeyStatus('anthropic')).resolves.toEqual(saved);

    await expect(deleteKey('anthropic')).resolves.toEqual({ present: false, lastFour: null });
    await expect(getKeyStatus('anthropic')).resolves.toEqual({ present: false, lastFour: null });
  });

  it('never exposes key material in a status', async () => {
    const secret = 'sk-ant-api03-super-secret-5678';
    const status = await saveKey('anthropic', secret);

    expect(Object.keys(status).sort()).toEqual(['lastFour', 'present']);
    expect(status.lastFour).toBe('5678');
    expect(JSON.stringify(status)).not.toContain(secret);
    expect(JSON.stringify(status)).not.toContain('super-secret');
  });

  it('keeps a key per provider', async () => {
    await saveKey('anthropic', 'key-anthropic-aaaaaaaa');
    await saveKey('openai', 'key-openai-bbbbbbbbb');

    expect((await getKeyStatus('anthropic')).lastFour).toBe('aaaa');
    expect((await getKeyStatus('openai')).lastFour).toBe('bbbb');
    expect((await getKeyStatus('google')).present).toBe(false);
  });

  it('rejects the mock provider and an empty or malformed key', async () => {
    await expect(saveKey('mock', 'sk-test')).rejects.toBeInstanceOf(IpcError);
    await expect(saveKey('mock', 'sk-test')).rejects.toMatchObject({ code: 'E_VALIDATION' });
    await expect(saveKey('anthropic', '')).rejects.toMatchObject({ code: 'E_VALIDATION' });
    await expect(saveKey('anthropic', 'too-short')).rejects.toMatchObject({
      code: 'E_VALIDATION',
    });
  });
});
