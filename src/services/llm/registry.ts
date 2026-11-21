import { createMockProvider } from './mock';
import type { LlmProvider, ProviderId } from './provider';

export interface ProviderOption {
  id: ProviderId;
  label: string;
  available: boolean;
  note: string;
}

export const providerOptions: readonly ProviderOption[] = [
  {
    id: 'mock',
    label: 'Mock',
    available: true,
    note: 'Deterministic offline fixtures. No network, no key.',
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    available: false,
    note: 'Wired in a later milestone; the desktop shell will hold the key.',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    available: false,
    note: 'Wired in a later milestone; the desktop shell will hold the key.',
  },
  {
    id: 'ollama',
    label: 'Ollama',
    available: false,
    note: 'Local HTTP provider planned; unavailable in the browser build.',
  },
];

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
  needsKey: boolean;
  /** Prefilled into an empty model field when the provider is chosen. */
  defaultModel: string;
  /** Empty when the provider has no external docs page. */
  docsUrl: string;
}

export const PROVIDERS: readonly ProviderMetadata[] = [
  {
    id: 'mock',
    label: 'Mock (offline fixtures)',
    needsKey: false,
    defaultModel: 'mock',
    docsUrl: '',
  },
  {
    id: 'anthropic',
    label: 'Anthropic',
    needsKey: true,
    defaultModel: 'claude-sonnet-4-5',
    docsUrl: 'https://docs.anthropic.com/en/api',
  },
  {
    id: 'openai',
    label: 'OpenAI',
    needsKey: true,
    defaultModel: 'gpt-5',
    docsUrl: 'https://platform.openai.com/docs',
  },
  {
    id: 'google',
    label: 'Google',
    needsKey: true,
    defaultModel: 'gemini-2.5-pro',
    docsUrl: 'https://ai.google.dev/gemini-api/docs',
  },
  {
    id: 'ollama',
    label: 'Ollama',
    needsKey: false,
    defaultModel: 'llama3.1:8b',
    docsUrl: 'https://ollama.com',
  },
];

/** LLM failures use the taxonomy in `docs/ARCHITECTURE.md` section 11. */
export type LlmErrorCode =
  | 'E_LLM_AUTH'
  | 'E_LLM_RATE_LIMIT'
  | 'E_LLM_TIMEOUT'
  | 'E_LLM_SCHEMA'
  | 'E_LLM_CONTEXT'
  /** Not a provider failure: an inconsistent settings value. */
  | 'E_VALIDATION';

export class LlmProviderError extends Error {
  readonly code: LlmErrorCode;

  constructor(code: LlmErrorCode, message: string) {
    super(message);
    this.name = 'LlmProviderError';
    this.code = code;
  }
}

/** The only settings field `activeProvider` needs. */
export interface ProviderSelection {
  provider: ProviderId;
}

const unavailable: Partial<Record<ProviderId, LlmProvider>> = {};

/**
 * A provider that is listed but not implemented yet (M2-05/M2-06 replace this
 * with a real implementation). Every method fails with `E_LLM_AUTH` so a UI
 * that calls it shows the same actionable error as a missing key.
 */
function createUnimplementedProvider(metadata: ProviderMetadata): LlmProvider {
  const fail = (): Promise<never> =>
    Promise.reject(
      new LlmProviderError(
        'E_LLM_AUTH',
        `${metadata.label} provider not implemented yet in this build.`,
      ),
    );

  return {
    id: metadata.id,
    label: metadata.label,
    summarise: fail,
    chat: fail,
    complete: fail,
  };
}

/**
 * Resolves the configured provider id to a provider instance. Mock always
 * resolves; the four network providers resolve to their placeholder until
 * M2-05/M2-06 install the real implementation, so the registry shape does not
 * change when that lands.
 *
 * @throws {LlmProviderError} `E_VALIDATION` for an id outside `PROVIDERS`.
 */
export function activeProvider(settings: ProviderSelection): LlmProvider {
  const metadata = PROVIDERS.find((provider) => provider.id === settings.provider);
  if (metadata === undefined) {
    throw new LlmProviderError('E_VALIDATION', `Unknown provider "${String(settings.provider)}".`);
  }

  if (metadata.id === 'mock') return mock;

  const existing = unavailable[metadata.id];
  if (existing !== undefined) return existing;

  const created = createUnimplementedProvider(metadata);
  unavailable[metadata.id] = created;
  return created;
}
