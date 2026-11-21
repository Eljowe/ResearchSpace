/**
 * Privacy acknowledgement and provider indicator model (TASKS M6-06).
 *
 * Pure and synchronous. The acknowledgement is stored under
 * `researchSpace.privacyAck.v1` as `{ "providers": [...] }`; the injectable
 * storage interface keeps tests on a `Map` and lets the components pass the
 * real `window.localStorage` at the edge. The mock provider never needs an
 * acknowledgement because it makes no network request.
 */

import { z } from 'zod';
import type { BriefUsage } from '../../services/llm/brief';
import type { ProviderId } from '../../services/llm/provider';
import { PROVIDERS } from '../../services/llm/registry';

export const PRIVACY_ACK_KEY = 'researchSpace.privacyAck.v1';

/** The minimal Web Storage surface the acknowledgement needs. */
export interface AckStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Provider ids the user has explicitly sent source text to. */
export type PrivacyAck = readonly ProviderId[];

const PROVIDER_IDS = [
  'mock',
  'anthropic',
  'openai',
  'google',
  'ollama',
  'opencode',
] as const satisfies readonly ProviderId[];

const providerIdSchema = z.enum(PROVIDER_IDS);

const ackSchema = z.object({
  providers: z.array(providerIdSchema),
});

/**
 * The acknowledged providers, or an empty list when the key is missing,
 * malformed, or storage is unavailable. Duplicates collapse to one entry.
 */
export function readAck(storage: AckStorage): PrivacyAck {
  try {
    const raw = storage.getItem(PRIVACY_ACK_KEY);
    if (raw === null) return [];

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }

    const result = ackSchema.safeParse(parsed);
    return result.success ? [...new Set(result.data.providers)] : [];
  } catch {
    return [];
  }
}

/**
 * Records an acknowledgement for one provider and returns the merged list.
 * The mock provider is never stored, and storage failures still return the new
 * in-memory list so the current session can proceed.
 */
export function writeAck(storage: AckStorage, providerId: ProviderId): PrivacyAck {
  const current = readAck(storage);
  if (providerId === 'mock' || current.includes(providerId)) return current;

  const next = [...current, providerId];
  try {
    storage.setItem(PRIVACY_ACK_KEY, JSON.stringify({ providers: next }));
  } catch {
    // Consent is remembered for this session even when persistence is blocked.
  }
  return next;
}

/**
 * Whether this provider still needs a privacy acknowledgement. Only the mock
 * provider is exempt: every other provider is a network destination and the
 * user must acknowledge it once, per provider.
 */
export function needsAck(ack: PrivacyAck, providerId: ProviderId): boolean {
  if (providerId === 'mock') return false;
  return !ack.includes(providerId);
}

/** The exact sentence shown on the checkbox and on the first-generate prompt. */
export function ackLineFor(providerLabel: string, model: string): string {
  const label = providerLabel.trim();
  const modelId = model.trim();
  const sentence = `I understand source text is sent to ${label} when generating briefs.`;
  return modelId.length > 0 ? `${sentence} Model: ${modelId}.` : sentence;
}

/** Static display label for a provider id. */
export function providerLabelForId(providerId: ProviderId): string {
  return PROVIDERS.find((metadata) => metadata.id === providerId)?.label ?? providerId;
}

/**
 * The provider a brief record came from, derived from its model id. Custom
 * models outside the registry fall back to the model id itself.
 */
export function providerLabelForModel(model: string): string {
  const token = model.trim();
  if (token.length === 0) return 'Unknown provider';

  const metadata = PROVIDERS.find(
    (candidate) =>
      candidate.id === token ||
      candidate.defaultModel === token ||
      candidate.models.includes(token),
  );
  return metadata?.label ?? token;
}

/** The configured model, or the provider default when the setting is empty. */
export function effectiveModelLabel(providerId: ProviderId, model: string): string {
  const trimmed = model.trim();
  if (trimmed.length > 0) return trimmed;
  return PROVIDERS.find((metadata) => metadata.id === providerId)?.defaultModel ?? providerId;
}

function groupDigits(value: number): string {
  const safe = Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
  return String(safe).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** `2,126 + 2,462 tokens`; zero and unusable counts render as `0`. */
export function formatTokenUsage(usage: BriefUsage): string {
  return `${groupDigits(usage.inputTokens)} + ${groupDigits(usage.outputTokens)} tokens`;
}

/** `1 attempt` / `2 attempts`; unusable counts collapse to one. */
export function attemptsLabel(attempts: number): string {
  const count = Number.isFinite(attempts) && attempts > 1 ? Math.round(attempts) : 1;
  return `${count} attempt${count === 1 ? '' : 's'}`;
}
