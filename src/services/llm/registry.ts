import { createAnthropicProvider } from './anthropic';
import { LlmProviderError } from './errors';
import { createGoogleProvider } from './google';
import { createMockProvider } from './mock';
import { OLLAMA_LABEL, createOllamaProvider } from './ollama';
import { createOpenAiCompatibleProvider } from './openai-compatible';
import type { LlmProvider, ProviderId } from './provider';

/** Re-exported here so every existing call site keeps its `registry` import. */
export { LlmProviderError, type LlmErrorCode } from './errors';

export interface ProviderOption {
  id: ProviderId;
  label: string;
  available: boolean;
  note: string;
}

const mock = createMockProvider();

const registry: Partial<Record<ProviderId, LlmProvider>> = {
  mock,
};

export function getProvider(id: ProviderId): LlmProvider {
  const provider = registry[id];
  if (provider === undefined) {
    throw new Error(`Provider "${id}" is not available in this build. Select Mock.`);
  }
  return provider;
}

export const defaultProvider: LlmProvider = mock;

export function listInstalledProviders(): LlmProvider[] {
  return Object.values(registry).filter(
    (provider): provider is LlmProvider => provider !== undefined,
  );
}

/**
 * Static metadata for every provider the settings screen offers. `needsKey`
 * decides whether key management is shown; Ollama runs locally and needs none.
 */
export interface ProviderMetadata {
  id: ProviderId;
  label: string;
  /** False when the transport is listed but cannot run in this build. */
  available: boolean;
  /** Honest one-line status shown next to the label; never promises more than the code does. */
  note: string;
  needsKey: boolean;
  /** Prefilled into an empty model field when the provider is chosen. */
  defaultModel: string;
  /** Model ids worth offering as hints; `defaultModel` is the first entry. */
  models: readonly string[];
  /** Empty when the provider has no external docs page. */
  docsUrl: string;
}

export const PROVIDERS: readonly ProviderMetadata[] = [
  {
    id: 'mock',
    label: 'Mock (offline fixtures)',
    available: true,
    note: 'Deterministic offline fixtures. No network, no key.',
    needsKey: false,
    defaultModel: 'mock',
    models: ['mock'],
    docsUrl: '',
  },
  {
    id: 'opencode',
    label: 'OpenCode Go (OpenAI-compatible)',
    available: true,
    note: 'Chat-completions endpoint from Settings; default model gpt-6-luna, cheap fallback gpt-5.4-nano.',
    needsKey: true,
    // Verified served by https://api.openai.com/v1 on 2026-11-21.
    defaultModel: 'gpt-6-luna',
    models: ['gpt-6-luna', 'gpt-5.6-luna', 'gpt-5.4-nano'],
    docsUrl: '',
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    available: true,
    note: 'Native Messages API; the key is held by the desktop shell or this session.',
    needsKey: true,
    // Assumption: the ids below are the current Sonnet/Haiku generation as
    // known when this transport landed; model ids cannot be verified offline.
    // `defaultModel` is the first entry in `models`.
    defaultModel: 'claude-sonnet-4-6',
    models: ['claude-sonnet-4-6', 'claude-haiku-4-5'],
    docsUrl: 'https://docs.anthropic.com/en/api',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    available: true,
    note: 'OpenAI chat-completions API at https://api.openai.com/v1; the key is held by the desktop shell or this session.',
    needsKey: true,
    // The current small models from the vendor's list (2026-11-22).
    // `gpt-5.4-nano` is deprecated upstream and stays in the price table only,
    // so briefs stored with it still estimate.
    defaultModel: 'gpt-6-luna',
    models: ['gpt-6-luna', 'gpt-5.6-luna', 'gpt-6.1-terra'],
    docsUrl: 'https://platform.openai.com/docs',
  },
  {
    id: 'google',
    label: 'Google',
    available: true,
    note: 'Gemini API over its OpenAI-compatible endpoint; the key is held by the desktop shell or this session.',
    needsKey: true,
    // Assumption: the ids below are the Gemini generation as known when this
    // transport landed; model ids cannot be verified offline. `defaultModel`
    // is the first entry in `models`.
    defaultModel: 'gemini-2.5-flash',
    models: ['gemini-2.5-flash', 'gemini-2.5-pro'],
    docsUrl: 'https://ai.google.dev/gemini-api/docs',
  },
  {
    id: 'ollama',
    label: OLLAMA_LABEL,
    available: true,
    note: 'Runs a model on this machine; needs Ollama installed and the model pulled (for example: ollama pull qwen3:4b). No API key.',
    needsKey: false,
    defaultModel: 'qwen3:4b',
    models: ['qwen3:4b', 'qwen3:8b', 'gemma3:4b', 'llama3.2:3b'],
    docsUrl: 'https://ollama.com',
  },
];

/** Flattened status metadata; derived from `PROVIDERS` so the two cannot disagree. */
export const providerOptions: readonly ProviderOption[] = PROVIDERS.map(
  ({ id, label, available, note }) => ({ id, label, available, note }),
);

/** The settings fields `activeProvider` needs. */
export interface ProviderSelection {
  provider: ProviderId;
  /** `opencode`: chat-completions root from settings; empty fails with E_VALIDATION on first call. */
  baseUrl?: string;
  /** `opencode`/`openai`/`anthropic`/`google`: model id; empty uses `defaultModel`. */
  model?: string;
  /** `opencode`/`openai`/`anthropic`/`google`: caller-supplied key. Never stored in settings or raised back up. */
  apiKey?: string;
}

/**
 * Resolves the configured provider id to a provider instance. Mock always
 * resolves; `opencode` builds an OpenAI-compatible provider from the settings'
 * base URL and model plus the caller-supplied key; `anthropic` builds the
 * native Messages provider from the settings' model plus the caller-supplied
 * key (it has no base URL field); `google` builds the Google (Gemini) provider
 * over its fixed OpenAI-compatible endpoint from the settings' model plus the
 * caller-supplied key; `openai` builds an OpenAI-compatible provider over the
 * fixed `https://api.openai.com/v1` root from the settings' model plus the
 * caller-supplied key; `ollama` builds the keyless local provider that posts
 * through the Rust loopback command, using the configured model or
 * `defaultModel`.
 *
 * @throws {LlmProviderError} `E_VALIDATION` for an id outside `PROVIDERS`.
 */
export function activeProvider(settings: ProviderSelection): LlmProvider {
  const metadata = PROVIDERS.find((provider) => provider.id === settings.provider);
  if (metadata === undefined) {
    throw new LlmProviderError('E_VALIDATION', `Unknown provider "${String(settings.provider)}".`);
  }

  if (metadata.id === 'mock') return mock;

  if (metadata.id === 'opencode') {
    const model = (settings.model ?? '').trim();
    return createOpenAiCompatibleProvider({
      id: metadata.id,
      label: metadata.label,
      baseUrl: settings.baseUrl ?? '',
      model: model.length > 0 ? model : metadata.defaultModel,
      apiKey: settings.apiKey ?? '',
      // Conservative provider-level floor, not a per-model fact.
      contextTokens: 128_000,
    });
  }

  if (metadata.id === 'openai') {
    const model = (settings.model ?? '').trim();
    return createOpenAiCompatibleProvider({
      id: metadata.id,
      label: metadata.label,
      baseUrl: 'https://api.openai.com/v1',
      model: model.length > 0 ? model : metadata.defaultModel,
      apiKey: settings.apiKey ?? '',
      // Conservative provider-level floor, not a per-model fact.
      contextTokens: 128_000,
    });
  }

  if (metadata.id === 'anthropic') {
    const model = (settings.model ?? '').trim();
    return createAnthropicProvider({
      model: model.length > 0 ? model : metadata.defaultModel,
      apiKey: settings.apiKey ?? '',
    });
  }

  if (metadata.id === 'google') {
    const model = (settings.model ?? '').trim();
    return createGoogleProvider({
      model: model.length > 0 ? model : metadata.defaultModel,
      apiKey: settings.apiKey ?? '',
    });
  }

  const model = (settings.model ?? '').trim();
  if (metadata.id === 'ollama') {
    return createOllamaProvider({
      model: model.length > 0 ? model : metadata.defaultModel,
    });
  }

  // Every ProviderId with metadata has a branch above; a new id needs one too.
  throw new LlmProviderError('E_VALIDATION', `Unknown provider "${String(metadata.id)}".`);
}
