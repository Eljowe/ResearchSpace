/**
 * Which provider will actually draft the brief (TASKS M2 brief generation).
 *
 * The settings row is a preference, not proof that a call can run: a network
 * provider also needs a key. This module is the single place that turns the
 * stored [`LlmSettings`] plus a key getter into one of three answers, so the
 * reader cannot show one provider in its chip and call another.
 *
 * - mock stays mock and needs no key;
 * - a keyless provider (local models) resolves to the real `LlmProvider`
 *   without reading a key;
 * - a network provider with a stored key resolves to the real `LlmProvider`;
 * - a network provider without a usable key resolves to `unavailable` carrying
 *   actionable copy. It is never silently replaced by the mock: that would hide
 *   a configuration failure behind a valid-looking brief.
 *
 * Pure apart from the injected key getter: no React, no Tauri, no network.
 * Importing `src/services/settings.ts` here would drag the IPC boundary into
 * the module and its unit test, so the caller passes `getKey`.
 */

import { IpcError, type LlmProviderId } from '../contracts';
import type { LlmProvider, ProviderId } from './provider';
import { PROVIDERS, activeProvider } from './registry';

/** Copy shown when a network provider is selected but has no key. */
export const MISSING_KEY_MESSAGE =
  'No API key is stored for this provider. Add one in Settings → Providers.';

/** The failure codes a missing or unreadable key can carry in the brief pane. */
export type BriefProviderUnavailableCode = 'E_LLM_AUTH' | 'E_LLM_PROVIDER' | 'E_VALIDATION';

/** The slice of the stored LLM settings the resolution needs. */
export interface BriefProviderSettings {
  provider: LlmProviderId;
  /** Empty means "the provider's default model". */
  model: string;
  /** OpenAI-compatible root; ignored by providers with a fixed endpoint. */
  baseUrl?: string;
}

/** Reads a stored key; `src/services/settings.ts#getKey` is the app's one. */
export type GetProviderKey = (provider: ProviderId) => Promise<string>;

export type BriefProviderResolution =
  | { kind: 'mock' }
  | {
      kind: 'provider';
      id: ProviderId;
      label: string;
      model: string;
      provider: LlmProvider;
    }
  | {
      kind: 'unavailable';
      id: ProviderId;
      label: string;
      model: string;
      code: BriefProviderUnavailableCode;
      reason: string;
    };

/** The configured model, or the provider default when the setting is empty. */
export function resolvedModel(providerId: ProviderId, model: string): string {
  const trimmed = model.trim();
  if (trimmed.length > 0) return trimmed;
  return PROVIDERS.find((candidate) => candidate.id === providerId)?.defaultModel ?? providerId;
}

function messageOf(error: unknown): string {
  if (error instanceof Error) {
    const message = error.message.trim();
    if (message.length > 0) return message;
  }
  return 'The API key could not be read from the system keychain.';
}

function unavailable(
  id: ProviderId,
  label: string,
  model: string,
  code: BriefProviderUnavailableCode,
  reason: string,
): BriefProviderResolution {
  return { kind: 'unavailable', id, label, model, code, reason };
}

/**
 * Resolves the provider a Generate/Regenerate click should use.
 *
 * @param input.settings the stored LLM preferences
 * @param input.getKey reads the keychain (or the browser session map)
 */
export async function resolveBriefProvider(input: {
  settings: BriefProviderSettings;
  getKey: GetProviderKey;
}): Promise<BriefProviderResolution> {
  const { settings, getKey } = input;
  const providerId: ProviderId = settings.provider;

  if (providerId === 'mock') return { kind: 'mock' };

  const metadata = PROVIDERS.find((candidate) => candidate.id === providerId);
  if (metadata === undefined) {
    return unavailable(
      providerId,
      String(providerId),
      resolvedModel(providerId, settings.model),
      'E_VALIDATION',
      `Unknown provider "${String(providerId)}".`,
    );
  }

  const model = resolvedModel(metadata.id, settings.model);

  let apiKey = '';
  if (metadata.needsKey) {
    try {
      apiKey = await getKey(metadata.id);
    } catch (error) {
      const missing = error instanceof IpcError && error.code === 'E_NOT_FOUND';
      return unavailable(
        metadata.id,
        metadata.label,
        model,
        missing ? 'E_LLM_AUTH' : 'E_LLM_PROVIDER',
        missing ? MISSING_KEY_MESSAGE : messageOf(error),
      );
    }

    if (apiKey.trim().length === 0) {
      return unavailable(metadata.id, metadata.label, model, 'E_LLM_AUTH', MISSING_KEY_MESSAGE);
    }
  }

  try {
    const provider = activeProvider({
      provider: metadata.id,
      model,
      ...(metadata.needsKey ? { apiKey } : {}),
      ...(settings.baseUrl === undefined ? {} : { baseUrl: settings.baseUrl }),
    });
    return { kind: 'provider', id: metadata.id, label: provider.label, model, provider };
  } catch (error) {
    return unavailable(metadata.id, metadata.label, model, 'E_VALIDATION', messageOf(error));
  }
}
