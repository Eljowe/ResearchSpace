/**
 * Shared HTTP transport for network LLM providers (TASKS M2-05).
 *
 * Both adapters (OpenAI-compatible chat-completions and Anthropic's native
 * `/v1/messages`) need the same skeleton: one POST, an injected `fetch` so unit
 * tests never touch the network, 429/5xx retries with injectable delays, a
 * timeout via `AbortController`, and the taxonomy in `docs/ARCHITECTURE.md`
 * section 11. Only the URL, headers, body shape, and response mapping differ,
 * so those stay in the adapters.
 *
 * Errors carry a code and a fixed sentence. They never carry the response body,
 * the request body, or the API key; adapters keep the key in the instance and
 * put it only in a header.
 */

import { LlmProviderError } from './registry';

/** Injected transport; global `fetch` when omitted. */
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/** 1s, 2s, 4s between attempts, matching ARCHITECTURE section 11. */
export const LLM_RETRY_DELAYS_MS: readonly number[] = [1000, 2000, 4000];
export const LLM_MAX_ATTEMPTS = 3;
/** A single completion may not run longer than this. */
export const LLM_TIMEOUT_MS = 120_000;

/** Shortest https check for a boundary value; the settings schema is stricter. */
export function isHttpsUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed.startsWith('https://')) return false;
  try {
    const url = new URL(trimmed);
    return url.protocol === 'https:' && url.host.length > 0;
  } catch {
    return false;
  }
}

/** A reachable endpoint answered with something unusable. */
export function upstreamError(message: string): LlmProviderError {
  return new LlmProviderError('E_LLM_UPSTREAM', message);
}

/** No credential was configured; callers surface this before any network call. */
export function missingApiKeyError(label: string): LlmProviderError {
  return new LlmProviderError(
    'E_LLM_AUTH',
    `No API key is stored for ${label}. Add it in Settings.`,
  );
}

/** The configured endpoint root is present but not an https URL. */
export function invalidBaseUrlError(): LlmProviderError {
  return new LlmProviderError(
    'E_VALIDATION',
    'The API base URL must be an https:// URL. Set it in Settings.',
  );
}

/** Uses the caller's transport when one was injected, global `fetch` otherwise. */
export function resolveFetch(fetchImpl: FetchLike | undefined): FetchLike {
  return (
    fetchImpl ??
    ((input, init) => {
      return globalThis.fetch(input, init);
    })
  );
}

export interface JsonPostRequest {
  url: string;
  headers: Record<string, string>;
  /** Serialised with `JSON.stringify`; never echoed into an error. */
  body: unknown;
  /** Provider name used in user-facing sentences, e.g. `Anthropic`. */
  label: string;
  fetchImpl: FetchLike;
  retryDelaysMs: readonly number[];
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface JsonPostResult {
  /** Parsed response body; the adapter validates its shape. */
  body: unknown;
  /** Raw response text, kept for replay fixtures. */
  responseText: string;
  status: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function retryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/**
 * POSTs a JSON body and returns the parsed response, retrying 429/5xx up to
 * `LLM_MAX_ATTEMPTS` times. The timeout and the caller's abort signal cover the
 * whole attempt sequence, as before the extraction: one budget per completion.
 *
 * @throws {LlmProviderError} `E_LLM_AUTH` for 401/403, `E_LLM_UPSTREAM` for a
 *   network failure, a non-retryable status, malformed JSON, or exhausted
 *   retries.
 */
export async function postJson(request: JsonPostRequest): Promise<JsonPostResult> {
  const payload = JSON.stringify(request.body);

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, request.timeoutMs);
  const onAbort = (): void => {
    controller.abort();
  };
  request.signal?.addEventListener('abort', onAbort, { once: true });

  async function sleepBeforeRetry(attempt: number): Promise<void> {
    const fallback = LLM_RETRY_DELAYS_MS[LLM_MAX_ATTEMPTS - 2] ?? 0;
    const delay =
      request.retryDelaysMs[Math.min(attempt, request.retryDelaysMs.length - 1)] ?? fallback;
    if (delay > 0) await sleep(delay);
  }

  try {
    for (let attempt = 0; attempt < LLM_MAX_ATTEMPTS; attempt += 1) {
      if (attempt > 0) await sleepBeforeRetry(attempt - 1);

      let response: Response;
      try {
        response = await request.fetchImpl(request.url, {
          method: 'POST',
          headers: request.headers,
          body: payload,
          signal: controller.signal,
        });
      } catch {
        // Network failure or abort: no response body to inspect, and the
        // underlying error is never attached because it may carry the URL.
        throw upstreamError('The provider request did not complete (network error or timeout).');
      }

      if (response.status === 401 || response.status === 403) {
        throw new LlmProviderError(
          'E_LLM_AUTH',
          `The provider rejected the ${request.label} API key. Check the key in Settings.`,
        );
      }

      if (retryableStatus(response.status)) {
        if (attempt + 1 < LLM_MAX_ATTEMPTS) continue;
        throw upstreamError(
          `The provider kept returning HTTP ${response.status}; try again later.`,
        );
      }

      if (!response.ok) {
        throw upstreamError(`The provider returned HTTP ${response.status}.`);
      }

      const responseText = await response.text();
      let body: unknown;
      try {
        body = JSON.parse(responseText);
      } catch {
        throw upstreamError('The provider response was not valid JSON.');
      }

      return { body, responseText, status: response.status };
    }

    // The loop only exits above; this keeps the return type total.
    throw upstreamError('The provider request failed after every retry.');
  } finally {
    clearTimeout(timer);
    request.signal?.removeEventListener('abort', onAbort);
  }
}
