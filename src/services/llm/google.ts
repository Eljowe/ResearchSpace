/**
 * Google (Gemini) provider (TASKS M2-06).
 *
 * Google publishes an OpenAI-compatible chat-completions endpoint at
 * `https://generativelanguage.googleapis.com/v1beta/openai`, so this provider
 * is a thin configuration of the existing transport rather than a second
 * protocol implementation: `createOpenAiCompatibleProvider` supplies the
 * request shape (`max_completion_tokens`, no default temperature), the retry
 * and timeout policy, and the error taxonomy. Only the endpoint root and the
 * provider metadata differ.
 *
 * Key handling: the API key lives in the instance, is sent only in the
 * `Authorization: Bearer` header, and is never placed in a message, an error,
 * or a log. As with Anthropic the endpoint is fixed, so the settings' `baseUrl`
 * does not apply to this provider.
 *
 * Model ids used by the registry (`gemini-2.5-flash`, `gemini-2.5-pro`) are
 * offline assumptions; availability cannot be verified without a live key.
 */

import type { FetchLike } from './http';
import { createOpenAiCompatibleProvider } from './openai-compatible';
import type { LlmProvider } from './provider';

/** OpenAI-compatible endpoint root; `chatCompletionsUrl` appends `/chat/completions`. */
export const GOOGLE_COMPAT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai';
/** The fully composed endpoint, used in tests and error diagnosis. */
export const GOOGLE_CHAT_COMPLETIONS_URL = `${GOOGLE_COMPAT_BASE_URL}/chat/completions`;
/** Provider label in user-facing sentences. */
export const GOOGLE_LABEL = 'Google (Gemini, OpenAI-compatible)';

export interface GoogleProviderOptions {
  /** Default model; a request's own `model` wins. */
  model: string;
  /** Caller-supplied key; never stored in settings or echoed back up. */
  apiKey: string;
  fetchImpl?: FetchLike;
  /** Overrides the 1s/2s/4s backoff; tests pass zeros. */
  retryDelaysMs?: readonly number[];
  timeoutMs?: number;
}

/**
 * A provider instance over the Google compat endpoint. Construction is cheap
 * and side-effect free; a missing key surfaces on the first call as
 * `E_LLM_AUTH` before any network request.
 */
export function createGoogleProvider(options: GoogleProviderOptions): LlmProvider {
  return createOpenAiCompatibleProvider({
    id: 'google',
    label: GOOGLE_LABEL,
    baseUrl: GOOGLE_COMPAT_BASE_URL,
    model: options.model,
    apiKey: options.apiKey,
    // Conservative provider-level floor, not a model fact: the smallest window
    // any current Gemini model offers.
    contextTokens: 1_000_000,
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    ...(options.retryDelaysMs === undefined ? {} : { retryDelaysMs: options.retryDelaysMs }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
}
