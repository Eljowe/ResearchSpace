/**
 * The Settings → Providers "Test connection" action.
 *
 * A stored provider and model are a preference, not proof that an endpoint
 * answers. This module resolves the configured provider the same way the brief
 * pipeline does (`resolveBriefProvider`), then sends one small completion and
 * times it. The mock resolves without a request; a provider without a usable
 * key fails with the resolution's own code and copy.
 *
 * Pure formatting stays in the page's `testConnectionModel.ts`; this service
 * returns numbers and error codes. It never throws: the button must show a
 * result for every failure, including a missing key or a hanging endpoint.
 */

import { IpcError, type LlmSettings } from '../contracts';
import { getKey, getLlmSettings } from '../settings';
import { LlmProviderError } from './errors';
import type { ProviderId } from './provider';
import { resolveBriefProvider, type GetProviderKey } from './selection';

/** No endpoint gets more than this before the request is aborted. */
export const CONNECTION_TIMEOUT_MS = 20_000;

/** Copy that replaces a latency for the mock provider, which sends nothing. */
export const MOCK_CONNECTION_DETAIL =
  'Mock answers from offline fixtures; no request leaves this machine.';

export interface ConnectionTestDeps {
  getSettings?: () => Promise<LlmSettings>;
  getKey?: GetProviderKey;
  resolve?: typeof resolveBriefProvider;
  /** Injectable clock so tests can assert the reported latency. */
  now?: () => number;
}

export type ConnectionTestOutcome =
  | {
      status: 'ok';
      provider: ProviderId;
      model: string;
      latencyMs: number;
      detail: string;
    }
  | { status: 'failed'; code: string; message: string };

/**
 * The system line is deliberately small: connectivity is the question, not
 * brief quality, and an eight-token answer must be enough to finish.
 */
const SYSTEM_PROMPT = 'You are a connectivity check. Keep the answer to one word.';

function failure(error: unknown): ConnectionTestOutcome {
  if (error instanceof LlmProviderError || error instanceof IpcError) {
    return { status: 'failed', code: error.code, message: error.message };
  }
  if (error instanceof Error) {
    const message = error.message.trim();
    if (message.length > 0) return { status: 'failed', code: 'E_INTERNAL', message };
  }
  return {
    status: 'failed',
    code: 'E_INTERNAL',
    message: 'The provider test failed for an unknown reason.',
  };
}

/**
 * Resolves the configured provider and asks it for one short answer.
 *
 * @param deps injected settings, key reader, resolver and clock (tests use
 * them; the app passes none)
 */
export async function testConnection(
  deps: ConnectionTestDeps = {},
): Promise<ConnectionTestOutcome> {
  const readSettings = deps.getSettings ?? getLlmSettings;
  const readKey = deps.getKey ?? getKey;
  const resolve = deps.resolve ?? resolveBriefProvider;
  const now = deps.now ?? Date.now;

  try {
    const settings = await readSettings();
    const resolution = await resolve({ settings, getKey: readKey });

    if (resolution.kind === 'mock') {
      return {
        status: 'ok',
        provider: 'mock',
        model: 'mock',
        latencyMs: 0,
        detail: MOCK_CONNECTION_DETAIL,
      };
    }

    if (resolution.kind === 'unavailable') {
      return { status: 'failed', code: resolution.code, message: resolution.reason };
    }

    // A hanging endpoint must not wedge the button; the timer aborts the call.
    const controller = new AbortController();
    const startedAt = now();
    const timer = setTimeout(() => controller.abort(), CONNECTION_TIMEOUT_MS);
    try {
      await resolution.provider.complete({
        model: resolution.model,
        system: SYSTEM_PROMPT,
        user: 'Reply with the single word ok.',
        maxOutputTokens: 8,
        temperature: 0,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    const latencyMs = Math.round(now() - startedAt);
    return {
      status: 'ok',
      provider: resolution.id,
      model: resolution.model,
      latencyMs,
      detail: `Answered in ${latencyMs} ms.`,
    };
  } catch (error) {
    return failure(error);
  }
}
