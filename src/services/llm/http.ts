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

import {
  LlmProviderError,
  requestCancelledError,
  type LlmErrorDetails,
} from './errors';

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

/** A prompt that does not fit the model's context window, with safe details only. */
export function contextLimitError(
  label: string,
  details: Omit<LlmErrorDetails, 'provider'>,
): LlmProviderError {
  return new LlmProviderError(
    'E_LLM_CONTEXT',
    `${label} reported that the prompt is larger than the model's context window${sizedSuffix(details)}. Choose a model with a larger context.`,
    { provider: label, ...details },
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

/** Resolves after `ms`, or as soon as `signal` aborts, so a cancel ends a retry wait. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    // Added after the timer, so `onAbort` only runs once `timer` is bound.
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function retryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * A request that is too large is rejected as 400 (invalid request) or 413 (too
 * large), so only those statuses are inspected: an arbitrary 500 whose message
 * happens to mention limits must stay `E_LLM_UPSTREAM`.
 */
function contextRejectionStatus(status: number): boolean {
  return status === 400 || status === 413;
}

/** OpenAI-compatible servers name the condition in `error.code`. */
const CONTEXT_OVERFLOW_CODE = 'context_length_exceeded';

/**
 * Prose every provider family has used for the same condition. Case-insensitive
 * and applied only to strings, never to the request, and never echoed back.
 */
const CONTEXT_OVERFLOW_PATTERNS: readonly RegExp[] = [
  /context length/i,
  /prompt is too long/i,
  /maximum context/i,
  /too many tokens/i,
  /input is too long/i,
  /exceeds the maximum number of tokens/i,
  /exceeds the maximum token limit/i,
];

/** Anthropic states both numbers: `prompt is too long: 214285 tokens > 200000 maximum`. */
const ANTHROPIC_TOKEN_STATEMENT = /prompt is too long:\s*(\d+)\s*tokens?\s*>\s*(\d+)/i;

/** Depth-limited: a provider error body is shallow, and this never recurses far. */
function collectStrings(value: unknown, depth: number, out: string[]): void {
  if (depth > 3 || out.length >= 32) return;
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, depth + 1, out);
    return;
  }
  if (isRecord(value)) {
    for (const item of Object.values(value)) collectStrings(item, depth + 1, out);
  }
}

/** Every string in a diagnostic body; a plain-text body counts as one string. */
function diagnosticStrings(body: unknown): string[] {
  const out: string[] = [];
  collectStrings(body, 0, out);
  return out;
}

function errorField(body: unknown, key: string): unknown {
  if (!isRecord(body)) return undefined;
  const error = body['error'];
  return isRecord(error) ? error[key] : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * True when a 400/413 body describes a prompt that does not fit the context
 * window. Tolerates non-JSON bodies and unknown shapes: anything unreadable is
 * simply not a context rejection.
 */
function describesContextOverflow(body: unknown): boolean {
  const code = errorField(body, 'code');
  if (typeof code === 'string' && code.toLowerCase() === CONTEXT_OVERFLOW_CODE) return true;
  return diagnosticStrings(body).some((text) =>
    CONTEXT_OVERFLOW_PATTERNS.some((pattern) => pattern.test(text)),
  );
}

/** The limit and prompt size when the body states them, in tokens; else nothing. */
function readContextDetails(body: unknown): LlmErrorDetails {
  for (const text of diagnosticStrings(body)) {
    const match = ANTHROPIC_TOKEN_STATEMENT.exec(text);
    if (match !== null) {
      const promptTokens = Number(match[1]);
      const limitTokens = Number(match[2]);
      const details: LlmErrorDetails = {};
      if (Number.isFinite(promptTokens)) details.promptTokens = promptTokens;
      if (Number.isFinite(limitTokens)) details.limitTokens = limitTokens;
      return details;
    }
  }

  const limitTokens = readNumber(errorField(body, 'limit'));
  const promptTokens = readNumber(errorField(body, 'prompt_tokens'));
  const details: LlmErrorDetails = {};
  if (limitTokens !== undefined) details.limitTokens = limitTokens;
  if (promptTokens !== undefined) details.promptTokens = promptTokens;
  return details;
}

/** `: 214285 tokens for a 200000-token limit`, or nothing when the body gave no numbers. */
function sizedSuffix(details: Omit<LlmErrorDetails, 'provider'>): string {
  const { promptTokens, limitTokens } = details;
  if (promptTokens !== undefined && limitTokens !== undefined) {
    return ` (${promptTokens} tokens for a ${limitTokens}-token limit)`;
  }
  if (limitTokens !== undefined) return ` (${limitTokens}-token limit)`;
  return '';
}

/** Reads a non-OK body for diagnosis; any read or parse failure means "no detail". */
async function readDiagnosticBody(response: Response): Promise<unknown> {
  try {
    const text = await response.text();
    if (text.trim().length === 0) return undefined;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  } catch {
    return undefined;
  }
}

/**
 * POSTs a JSON body and returns the parsed response, retrying 429/5xx up to
 * `LLM_MAX_ATTEMPTS` times. The timeout and the caller's abort signal cover the
 * whole attempt sequence, as before the extraction: one budget per completion.
 *
 * @throws {LlmProviderError} `E_LLM_AUTH` for 401/403, `E_LLM_CONTEXT` for a
 *   400/413 body that names a context-length rejection, `E_LLM_UPSTREAM` for a
 *   network failure, another non-retryable status, malformed JSON, or exhausted
 *   retries.
 */
export async function postJson(request: JsonPostRequest): Promise<JsonPostResult> {
  const payload = JSON.stringify(request.body);

  const controller = new AbortController();
  // Set only by this transport's own timer, so an abort can be told apart from
  // the caller's cancellation.
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, request.timeoutMs);
  const onAbort = (): void => {
    controller.abort();
  };
  request.signal?.addEventListener('abort', onAbort, { once: true });

  function timeoutError(): LlmProviderError {
    const seconds = Math.max(1, Math.round(request.timeoutMs / 1000));
    return new LlmProviderError(
      'E_LLM_TIMEOUT',
      `${request.label} did not answer within ${seconds} seconds.`,
      { provider: request.label },
    );
  }

  /** The abort that ended the attempt: this transport's timeout, or the caller's. */
  function abortFailure(): LlmProviderError {
    return timedOut ? timeoutError() : requestCancelledError();
  }

  function callerCancelled(): boolean {
    return request.signal?.aborted === true;
  }

  async function sleepBeforeRetry(attempt: number): Promise<void> {
    const fallback = LLM_RETRY_DELAYS_MS[LLM_MAX_ATTEMPTS - 2] ?? 0;
    const delay =
      request.retryDelaysMs[Math.min(attempt, request.retryDelaysMs.length - 1)] ?? fallback;
    if (delay > 0) await sleep(delay, controller.signal);
  }

  try {
    for (let attempt = 0; attempt < LLM_MAX_ATTEMPTS; attempt += 1) {
      // A signal that was already aborted never fires its listener, so check
      // before every attempt as well as after the retry wait.
      if (callerCancelled() || timedOut) throw abortFailure();
      if (attempt > 0) await sleepBeforeRetry(attempt - 1);
      if (callerCancelled() || timedOut) throw abortFailure();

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
        if (callerCancelled() || timedOut) throw abortFailure();
        throw upstreamError('The provider request did not complete (network error or timeout).');
      }

      if (response.status === 401 || response.status === 403) {
        throw new LlmProviderError(
          'E_LLM_AUTH',
          `The provider rejected the ${request.label} API key. Check the key in Settings.`,
        );
      }

      // 400/413 are outside `retryableStatus`, so a context rejection fails on
      // the first attempt: a retry of the same prompt cannot succeed.
      if (contextRejectionStatus(response.status)) {
        const diagnostic = await readDiagnosticBody(response);
        if (describesContextOverflow(diagnostic)) {
          throw contextLimitError(request.label, readContextDetails(diagnostic));
        }
        throw upstreamError(`The provider returned HTTP ${response.status}.`);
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
