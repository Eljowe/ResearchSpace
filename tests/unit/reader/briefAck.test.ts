import { describe, expect, it } from 'vitest';
import {
  PRIVACY_ACK_KEY,
  ackLineFor,
  attemptsLabel,
  effectiveModelLabel,
  formatTokenUsage,
  isLocalProvider,
  needsAck,
  providerIdForModel,
  providerLabelForId,
  providerLabelForModel,
  providersForModel,
  readAck,
  shortProviderLabel,
  topbarStatusLabel,
  writeAck,
  type AckStorage,
} from '../../../src/features/reader/briefAckModel';
import type { ProviderId } from '../../../src/services/llm/provider';
import { PROVIDERS } from '../../../src/services/llm/registry';

class MockStorage implements AckStorage {
  private readonly data = new Map<string, string>();

  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.data.set(key, value);
  }

  get size(): number {
    return this.data.size;
  }
}

function readJson(storage: MockStorage): unknown {
  const raw = storage.getItem(PRIVACY_ACK_KEY);
  return raw === null ? null : JSON.parse(raw);
}

const throwingStorage: AckStorage = {
  getItem() {
    throw new Error('storage blocked');
  },
  setItem() {
    throw new Error('storage blocked');
  },
};

describe('readAck', () => {
  it('returns no acknowledgements for a fresh storage', () => {
    expect(readAck(new MockStorage())).toEqual([]);
  });

  it('reads the providers recorded under the versioned key', () => {
    const storage = new MockStorage();
    storage.setItem(PRIVACY_ACK_KEY, JSON.stringify({ providers: ['opencode', 'openai'] }));

    expect(readAck(storage)).toEqual(['opencode', 'openai']);
  });

  it('collapses duplicate provider entries', () => {
    const storage = new MockStorage();
    storage.setItem(PRIVACY_ACK_KEY, JSON.stringify({ providers: ['opencode', 'opencode'] }));

    expect(readAck(storage)).toEqual(['opencode']);
  });

  const malformed = [
    { label: 'invalid JSON', raw: 'not json' },
    { label: 'an array instead of an object', raw: '["opencode"]' },
    { label: 'a non-array providers field', raw: '{"providers":"opencode"}' },
    { label: 'an unknown provider id', raw: '{"providers":["opencode","not-a-provider"]}' },
    { label: 'an empty object', raw: '{}' },
  ];

  it.each(malformed)('ignores $label', ({ raw }) => {
    const storage = new MockStorage();
    storage.setItem(PRIVACY_ACK_KEY, raw);

    expect(readAck(storage)).toEqual([]);
  });

  it('treats blocked storage as "not acknowledged" instead of throwing', () => {
    expect(readAck(throwingStorage)).toEqual([]);
  });
});

describe('writeAck', () => {
  it('stores the acknowledgement under the versioned key', () => {
    const storage = new MockStorage();

    expect(writeAck(storage, 'opencode')).toEqual(['opencode']);
    expect(readJson(storage)).toEqual({ providers: ['opencode'] });
  });

  it('merges a second provider without dropping the first', () => {
    const storage = new MockStorage();
    writeAck(storage, 'opencode');

    expect(writeAck(storage, 'openai')).toEqual(['opencode', 'openai']);
    expect(readAck(storage)).toEqual(['opencode', 'openai']);
  });

  it('is idempotent for an already acknowledged provider', () => {
    const storage = new MockStorage();
    writeAck(storage, 'opencode');

    expect(writeAck(storage, 'opencode')).toEqual(['opencode']);
    expect(readJson(storage)).toEqual({ providers: ['opencode'] });
  });

  it('never stores the mock provider', () => {
    const storage = new MockStorage();

    expect(writeAck(storage, 'mock')).toEqual([]);
    expect(storage.size).toBe(0);
  });

  it('never stores the local Ollama provider', () => {
    const storage = new MockStorage();

    expect(writeAck(storage, 'ollama')).toEqual([]);
    expect(storage.size).toBe(0);
  });

  it('returns the new list even when storage refuses the write', () => {
    expect(writeAck(throwingStorage, 'opencode')).toEqual(['opencode']);
  });

  it('preserves the acknowledgement for the rest of the session if storage fails', () => {
    const storage: AckStorage = {
      getItem: () => null,
      setItem: () => {
        throw new Error('quota');
      },
    };

    expect(writeAck(storage, 'opencode')).toEqual(['opencode']);
  });
});

describe('needsAck', () => {
  const unacked: ProviderId[] = [];
  const ackedOpencode: ProviderId[] = ['opencode'];

  const cases: { label: string; ack: ProviderId[]; provider: ProviderId; expected: boolean }[] = [
    { label: 'the mock provider never needs one', ack: unacked, provider: 'mock', expected: false },
    {
      label: 'the mock provider stays exempt after other acks',
      ack: ackedOpencode,
      provider: 'mock',
      expected: false,
    },
    {
      label: 'the local Ollama provider never needs one',
      ack: unacked,
      provider: 'ollama',
      expected: false,
    },
    {
      label: 'the local Ollama provider stays exempt with a legacy stored ack',
      ack: ['ollama'],
      provider: 'ollama',
      expected: false,
    },
    {
      label: 'a network provider needs one before acknowledgement',
      ack: unacked,
      provider: 'opencode',
      expected: true,
    },
    {
      label: 'a network provider does not need one after acknowledgement',
      ack: ackedOpencode,
      provider: 'opencode',
      expected: false,
    },
    {
      label: 'an acknowledgement for another provider does not count',
      ack: ackedOpencode,
      provider: 'openai',
      expected: true,
    },
  ];

  it.each(cases)('$label', ({ ack, provider, expected }) => {
    expect(needsAck(ack, provider)).toBe(expected);
  });

  it('needs a network provider acknowledged exactly once', () => {
    const storage = new MockStorage();

    expect(needsAck(readAck(storage), 'opencode')).toBe(true);
    const ack = writeAck(storage, 'opencode');
    expect(needsAck(ack, 'opencode')).toBe(false);
    expect(needsAck(readAck(storage), 'opencode')).toBe(false);
  });
});

describe('ackLineFor', () => {
  const cases: { label: string; provider: string; model: string; expected: string }[] = [
    {
      label: 'names the provider and model',
      provider: 'OpenAI',
      model: 'gpt-5',
      expected: 'I understand source text is sent to OpenAI when generating briefs. Model: gpt-5.',
    },
    {
      label: 'omits the model note when no model is configured',
      provider: 'Anthropic',
      model: '',
      expected: 'I understand source text is sent to Anthropic when generating briefs.',
    },
    {
      label: 'trims whitespace around both values',
      provider: ' Google ',
      model: '  ',
      expected: 'I understand source text is sent to Google when generating briefs.',
    },
  ];

  it.each(cases)('$label', ({ provider, model, expected }) => {
    expect(ackLineFor(provider, model)).toBe(expected);
  });

  it('keeps the checkbox sentence from UX 12 when no model is shown', () => {
    expect(ackLineFor('OpenAI', '')).toBe(
      'I understand source text is sent to OpenAI when generating briefs.',
    );
  });

  it('still names the provider when a model is shown', () => {
    expect(ackLineFor('OpenAI', 'gpt-5')).toContain('I understand source text is sent to OpenAI');
  });
});

describe('provider labels', () => {
  it('maps provider ids to their registry labels', () => {
    expect(providerLabelForId('mock')).toBe('Mock (offline fixtures)');
    expect(providerLabelForId('opencode')).toBe('OpenCode Go (OpenAI-compatible)');
  });

  const modelCases: { model: string; expected: string }[] = [
    { model: 'mock', expected: 'Mock (offline fixtures)' },
    { model: 'gpt-6-luna', expected: 'OpenCode Go (OpenAI-compatible)' },
    { model: 'claude-haiku-5-5', expected: 'Anthropic' },
    { model: 'gpt-5.6-luna', expected: 'OpenCode Go (OpenAI-compatible)' },
    { model: 'acme-private-model', expected: 'acme-private-model' },
    { model: '   ', expected: 'Unknown provider' },
  ];

  it.each(modelCases)('derives "$expected" from "$model"', ({ model, expected }) => {
    expect(providerLabelForModel(model)).toBe(expected);
  });

  it('uses the configured model, else the provider default', () => {
    expect(effectiveModelLabel('opencode', ' deepseek-4.1-flash ')).toBe('deepseek-4.1-flash');
    expect(effectiveModelLabel('opencode', '')).toBe('gpt-6-luna');
    expect(effectiveModelLabel('mock', '')).toBe('mock');
  });
});

describe('providerIdForModel', () => {
  const cases: { model: string; expected: ProviderId | null }[] = [
    { model: 'mock', expected: 'mock' },
    { model: 'gpt-6-luna', expected: 'opencode' },
    { model: 'claude-haiku-5-5', expected: 'anthropic' },
    { model: 'gpt-5.6-luna', expected: 'opencode' },
    { model: 'gemini-3.5-flash-lite', expected: 'google' },
    { model: 'qwen3:4b', expected: 'ollama' },
    { model: '   ', expected: null },
    { model: 'house-model-2', expected: null },
  ];

  it.each(cases)('derives the provider for "$model"', ({ model, expected }) => {
    expect(providerIdForModel(model)).toBe(expected);
  });

  it('trims the model id before matching', () => {
    expect(providerIdForModel('  gpt-5.6-luna  ')).toBe('opencode');
  });

  it('covers each provider id and its default model', () => {
    for (const provider of PROVIDERS) {
      expect(providerIdForModel(provider.id)).toBe(provider.id);
      expect(providersForModel(provider.id)).toEqual([provider.id]);
      expect(providersForModel(provider.defaultModel)).toContain(provider.id);
    }
  });
});

describe('providersForModel', () => {
  it('lists every provider that serves a shared model id in registry order', () => {
    expect(providersForModel('gpt-6-luna')).toEqual(['opencode', 'openai']);
  });

  it('lists the single provider for an unambiguous id', () => {
    expect(providersForModel('claude-sonnet-5-5')).toEqual(['anthropic']);
  });

  const cases: { model: string; expected: ProviderId[] }[] = [
    { model: 'mock', expected: ['mock'] },
    { model: 'qwen3:4b', expected: ['ollama'] },
    { model: '   ', expected: [] },
    { model: 'house-model-2', expected: [] },
  ];

  it.each(cases)('returns $expected for "$model"', ({ model, expected }) => {
    expect(providersForModel(model)).toEqual(expected);
  });

  it('trims and ignores the case of the model id', () => {
    expect(providersForModel('  GPT-6-Luna  ')).toEqual(['opencode', 'openai']);
  });

  it('collapses a provider whose id, default and list entry all match', () => {
    expect(providersForModel('mock')).toEqual(['mock']);
  });
});

describe('isLocalProvider', () => {
  const cases: { provider: ProviderId; expected: boolean }[] = [
    { provider: 'mock', expected: true },
    { provider: 'ollama', expected: true },
    { provider: 'opencode', expected: false },
    { provider: 'anthropic', expected: false },
    { provider: 'openai', expected: false },
    { provider: 'google', expected: false },
  ];

  it.each(cases)('returns $expected for $provider', ({ provider, expected }) => {
    expect(isLocalProvider(provider)).toBe(expected);
  });
});

describe('topbar status label', () => {
  const shortCases: { provider: ProviderId; expected: string }[] = [
    { provider: 'mock', expected: 'Mock' },
    { provider: 'opencode', expected: 'OpenCode Go' },
    { provider: 'anthropic', expected: 'Anthropic' },
    { provider: 'openai', expected: 'OpenAI' },
    { provider: 'google', expected: 'Google' },
    { provider: 'ollama', expected: 'Local' },
  ];

  it.each(shortCases)('shortens $provider to "$expected"', ({ provider, expected }) => {
    expect(shortProviderLabel(provider)).toBe(expected);
  });

  const cases: {
    label: string;
    provider: ProviderId;
    model: string;
    text: string;
    offline: boolean;
  }[] = [
    {
      label: 'keeps the offline mock string',
      provider: 'mock',
      model: '',
      text: 'Offline, Mock provider',
      offline: true,
    },
    {
      label: 'uses the provider default model when none is configured',
      provider: 'opencode',
      model: '',
      text: 'OpenCode Go, gpt-6-luna',
      offline: false,
    },
    {
      label: 'names a configured custom model',
      provider: 'opencode',
      model: 'deepseek-4.1-flash',
      text: 'OpenCode Go, deepseek-4.1-flash',
      offline: false,
    },
    {
      label: 'trims a configured model',
      provider: 'opencode',
      model: '  kimi-k2  ',
      text: 'OpenCode Go, kimi-k2',
      offline: false,
    },
    {
      label: 'labels Anthropic with its default model',
      provider: 'anthropic',
      model: '',
      text: 'Anthropic, claude-haiku-5-5',
      offline: false,
    },
    {
      label: 'labels OpenAI with its default model',
      provider: 'openai',
      model: '',
      text: 'OpenAI, gpt-6-luna',
      offline: false,
    },
    {
      label: 'labels Google with its default model',
      provider: 'google',
      model: '',
      text: 'Google, gemini-3.5-flash-lite',
      offline: false,
    },
    {
      label: 'labels the local provider with its default model',
      provider: 'ollama',
      model: '',
      text: 'Local, qwen3:4b',
      offline: true,
    },
    {
      label: 'names the configured local model',
      provider: 'ollama',
      model: 'qwen3:8b',
      text: 'Local, qwen3:8b',
      offline: true,
    },
    {
      label: 'names the configured Anthropic model',
      provider: 'anthropic',
      model: 'claude-opus-4-6',
      text: 'Anthropic, claude-opus-4-6',
      offline: false,
    },
  ];

  it.each(cases)('$label', ({ provider, model, text, offline }) => {
    expect(topbarStatusLabel(provider, model)).toEqual({ text, offline });
  });

  it('marks local providers offline', () => {
    expect(topbarStatusLabel('mock', 'gpt-6-luna').offline).toBe(true);
    expect(topbarStatusLabel('ollama', '').offline).toBe(true);
    for (const { provider } of shortCases) {
      if (provider === 'mock' || provider === 'ollama') continue;
      expect(topbarStatusLabel(provider, '').offline).toBe(false);
    }
  });
});

describe('usage formatting', () => {
  const cases: { input: number; output: number; expected: string }[] = [
    { input: 2126, output: 2462, expected: '2,126 + 2,462 tokens' },
    { input: 0, output: 0, expected: '0 + 0 tokens' },
    { input: 999, output: 1000, expected: '999 + 1,000 tokens' },
    { input: 1_234_567, output: 89, expected: '1,234,567 + 89 tokens' },
    { input: -12, output: Number.NaN, expected: '0 + 0 tokens' },
    { input: 10.6, output: 0.4, expected: '11 + 0 tokens' },
  ];

  it.each(cases)('formats $input and $output as "$expected"', ({ input, output, expected }) => {
    expect(formatTokenUsage({ inputTokens: input, outputTokens: output })).toBe(expected);
  });

  const attemptCases: { attempts: number; expected: string }[] = [
    { attempts: 1, expected: '1 attempt' },
    { attempts: 2, expected: '2 attempts' },
    { attempts: 3.4, expected: '3 attempts' },
    { attempts: 0, expected: '1 attempt' },
    { attempts: Number.NaN, expected: '1 attempt' },
  ];

  it.each(attemptCases)('formats $attempts as "$expected"', ({ attempts, expected }) => {
    expect(attemptsLabel(attempts)).toBe(expected);
  });
});
