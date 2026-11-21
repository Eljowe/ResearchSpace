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
