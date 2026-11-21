/**
 * OpenAI-compatible chat-completions provider (TASKS M2-05/M2-06).
 *
 * The user's OpenCode Go subscription speaks the OpenAI chat-completions
 * protocol, so one small adapter covers it (and any other compatible endpoint)
 * without adding a vendor SDK. Only `fetch` is used; the transport is injected
 * so unit tests script it and never touch the network.
 *
 * Key handling: the API key lives in the instance, is sent only in the
 * `Authorization` header, and is never placed in a message, an error, a
 * recording callback payload, or a log. Errors carry a code and a fixed
 * sentence, never the response body.
 */

import { briefSchema, type Brief } from '../../lib/brief/schema';
import { LlmProviderError } from './registry';
import type {
  ChatMessage,
  ChatRequest,
  CompletionRequest,
  CompletionResult,
  FinishReason,
  LlmProvider,
  ProviderId,
  SummariseRequest,
  TokenUsage,
} from './provider';

/**
 * Suggested sampling for legacy OpenAI-compatible servers (e.g. Ollama). It is
 * NOT sent by default: OpenAI's gpt-5.x family rejects any temperature other
 * than its own default, while omitting the field is valid on every compatible
 * server. Pass this (or any value) through the `temperature` option to opt in.
 */
export const OPENAI_COMPATIBLE_TEMPERATURE = 0.2;
/** The brief prompt needs room for the JSON; 4096 covers one paper section set. */
export const OPENAI_COMPATIBLE_MAX_TOKENS = 4096;
/** A single completion may not run longer than this. */
export const OPENAI_COMPATIBLE_TIMEOUT_MS = 120_000;
/** 1s, 2s, 4s between attempts, matching ARCHITECTURE section 11. */
export const OPENAI_COMPATIBLE_RETRY_DELAYS_MS: readonly number[] = [1000, 2000, 4000];
export const OPENAI_COMPATIBLE_MAX_ATTEMPTS = 3;

/** Kept small: the summary path is not used by the brief pipeline. */
const SUMMARY_CHAR_BUDGET = 24_000;

const CHAT_SYSTEM =
  'You are a research assistant. Answer in plain prose, grounded in the material you are given.';

const SUMMARY_SYSTEM =
  'You summarise research papers. You return STRICT JSON only with keys tldr, sections, ' +
  'terms and openQuestions; every claim carries verbatim quotes copied from the supplied text.';

/** Injected transport; global `fetch` when omitted. */
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/** The JSON body posted to `{baseUrl}/chat/completions`. */
export interface OpenAiChatRequestBody {
  model: string;
  messages: ChatMessage[];
  /** Sent only when the provider is configured with an explicit `temperature`. */
  temperature?: number;
  /** Modern OpenAI field (gpt-5.x rejects `max_tokens` with HTTP 400); legacy servers are handled when the Ollama provider id lands. */
  max_completion_tokens: number;
}

/**
 * One successful exchange, handed to `onExchange` for recording. It holds the
 * request body (no credentials) and the raw response text; replay fixtures are
 * built from it. The API key is never part of it.
 */
export interface OpenAiExchange {
  request: OpenAiChatRequestBody;
  status: number;
  /** Raw response body exactly as received. */
  responseText: string;
  /** `choices[0].message.content` from the parsed body. */
  text: string;
}

export interface OpenAiCompatibleOptions {
  id: ProviderId;
  label: string;
  /** Endpoint root, e.g. `https://gateway.example/v1`. A trailing slash is fine. */
  baseUrl: string;
  /** Default model; a request's own `model` wins. */
  model: string;
  apiKey: string;
  /**
   * Sampling temperature, omitted from the request body when unset. Leave it
   * unset for OpenAI's reasoning models (they reject any non-default value);
   * set it for legacy servers that expect one, e.g. `OPENAI_COMPATIBLE_TEMPERATURE`.
   */
  temperature?: number;
  fetchImpl?: FetchLike;
  /** Overrides the 1s/2s/4s backoff; tests pass zeros. */
  retryDelaysMs?: readonly number[];
  timeoutMs?: number;
  /** Called once per successful response; used to record a replay fixture. */
  onExchange?: (exchange: OpenAiExchange) => void;
}

/** `{baseUrl}/chat/completions` with exactly one separator slash. */
export function chatCompletionsUrl(baseUrl: string): string {
  return `${baseUrl.trim().replace(/\/+$/, '')}/chat/completions`;
}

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

function upstream(message: string): LlmProviderError {
  return new LlmProviderError('E_LLM_UPSTREAM', message);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** `choices[0].message.content`, or a typed shape error with no payload text. */
function readContent(body: unknown): string {
  if (!isRecord(body)) {
    throw upstream('The provider response was not a JSON object (expected a chat completion).');
  }

  const choices = body['choices'];
  if (!Array.isArray(choices) || choices.length === 0) {
    throw upstream('The provider response had no choices[] entry (expected choices[0]).');
  }

  const first: unknown = choices[0];
  if (!isRecord(first)) {
    throw upstream('The provider response choices[0] was not an object.');
  }

  const message = first['message'];
  if (!isRecord(message) || typeof message['content'] !== 'string') {
    throw upstream('The provider response had no string choices[0].message.content.');
  }

  return message['content'];
}

function readFinishReason(body: unknown): FinishReason | undefined {
  if (!isRecord(body)) return undefined;
  const choices = body['choices'];
  if (!Array.isArray(choices)) return undefined;
  const first: unknown = choices[0];
  if (!isRecord(first)) return undefined;
  const reason = first['finish_reason'];
  if (reason === 'stop') return 'stop';
  if (reason === 'length') return 'length';
  return undefined;
}

function readUsage(body: unknown): TokenUsage | undefined {
  if (!isRecord(body)) return undefined;
  const usage = body['usage'];
  if (!isRecord(usage)) return undefined;

  const prompt = usage['prompt_tokens'];
  const completion = usage['completion_tokens'];
  const input = typeof prompt === 'number' && Number.isFinite(prompt) ? prompt : undefined;
  const output =
    typeof completion === 'number' && Number.isFinite(completion) ? completion : undefined;
  if (input === undefined && output === undefined) return undefined;

  return { inputTokens: input ?? 0, outputTokens: output ?? 0 };
}

function retryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/**
 * A provider instance. Construction is cheap and side-effect free; config
 * problems surface on the first call as typed `LlmProviderError`s.
 */
export function createOpenAiCompatibleProvider(options: OpenAiCompatibleOptions): LlmProvider {
  const fetchImpl: FetchLike =
    options.fetchImpl ??
    ((input, init) => {
      return globalThis.fetch(input, init);
    });
  const retryDelays = options.retryDelaysMs ?? OPENAI_COMPATIBLE_RETRY_DELAYS_MS;
  const timeoutMs = options.timeoutMs ?? OPENAI_COMPATIBLE_TIMEOUT_MS;

  function failConfig(): LlmProviderError | null {
    if (!isHttpsUrl(options.baseUrl)) {
      return new LlmProviderError(
        'E_VALIDATION',
        'The API base URL must be an https:// URL. Set it in Settings.',
      );
    }
    if (options.apiKey.trim().length === 0) {
      return new LlmProviderError(
        'E_LLM_AUTH',
        `No API key is stored for ${options.label}. Add it in Settings.`,
      );
    }
    return null;
  }

  async function sleepBeforeRetry(attempt: number): Promise<void> {
    const fallback = OPENAI_COMPATIBLE_RETRY_DELAYS_MS[OPENAI_COMPATIBLE_MAX_ATTEMPTS - 2] ?? 0;
    const delay = retryDelays[Math.min(attempt, retryDelays.length - 1)] ?? fallback;
    if (delay > 0) await sleep(delay);
  }

  async function postCompletion(
    request: CompletionRequest,
  ): Promise<{
    body: unknown;
    responseText: string;
    status: number;
    requestBody: OpenAiChatRequestBody;
  }> {
    const model = request.model.trim().length > 0 ? request.model : options.model;
    const requestBody: OpenAiChatRequestBody = {
      model,
      messages: [
        { role: 'system', content: request.system },
        { role: 'user', content: request.user },
      ],
      // `request.temperature` is not forwarded: this provider applies sampling
      // only when the caller configured it on the instance (see options).
      ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
      max_completion_tokens: OPENAI_COMPATIBLE_MAX_TOKENS,
    };

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
    const onAbort = (): void => {
      controller.abort();
    };
    request.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      for (let attempt = 0; attempt < OPENAI_COMPATIBLE_MAX_ATTEMPTS; attempt += 1) {
        if (attempt > 0) await sleepBeforeRetry(attempt - 1);

        let response: Response;
        try {
          response = await fetchImpl(chatCompletionsUrl(options.baseUrl), {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${options.apiKey}`,
            },
            body: JSON.stringify(requestBody),
            signal: controller.signal,
          });
        } catch {
          // Network failure or abort: no response body to inspect, and the
          // underlying error is never attached because it may carry the URL.
          throw upstream('The provider request did not complete (network error or timeout).');
        }

        if (response.status === 401 || response.status === 403) {
          throw new LlmProviderError(
            'E_LLM_AUTH',
            `The provider rejected the ${options.label} API key. Check the key in Settings.`,
          );
        }

        if (retryableStatus(response.status)) {
          if (attempt + 1 < OPENAI_COMPATIBLE_MAX_ATTEMPTS) continue;
          throw upstream(`The provider kept returning HTTP ${response.status}; try again later.`);
        }

        if (!response.ok) {
          throw upstream(`The provider returned HTTP ${response.status}.`);
        }

        const responseText = await response.text();
        let body: unknown;
        try {
          body = JSON.parse(responseText);
        } catch {
          throw upstream('The provider response was not valid JSON.');
        }

        return { body, responseText, status: response.status, requestBody };
      }

      // The loop only exits above; this keeps the return type total.
      throw upstream('The provider request failed after every retry.');
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener('abort', onAbort);
    }
  }

  function parseBriefText(text: string): Brief {
    let candidate: unknown;
    try {
      candidate = JSON.parse(text);
    } catch {
      throw upstream('The provider response was not valid JSON.');
    }

    const parsed = briefSchema.safeParse(candidate);
    if (!parsed.success) {
      throw new LlmProviderError(
        'E_LLM_SCHEMA',
        'The provider response did not match the brief schema.',
      );
    }
    return parsed.data;
  }

  async function complete(request: CompletionRequest): Promise<CompletionResult> {
    const configError = failConfig();
    if (configError !== null) throw configError;

    const { body, responseText, status, requestBody } = await postCompletion(request);
    const text = readContent(body);
    const usage = readUsage(body);
    const finishReason = readFinishReason(body);

    options.onExchange?.({ request: requestBody, status, responseText, text });

    return {
      text,
      ...(usage === undefined ? {} : { usage }),
      ...(finishReason === undefined ? {} : { finishReason }),
    };
  }

  async function summarise(request: SummariseRequest): Promise<Brief> {
    const result = await complete({
      model: options.model,
      system: SUMMARY_SYSTEM,
      user: `Title: ${request.title}\n\n${request.text.slice(0, SUMMARY_CHAR_BUDGET)}`,
      maxOutputTokens: OPENAI_COMPATIBLE_MAX_TOKENS,
      // Required by CompletionRequest and unused here: sampling comes from options.
      temperature: 0,
    });
    return parseBriefText(result.text);
  }

  async function chat(request: ChatRequest): Promise<string> {
    const system =
      request.messages
        .filter((message) => message.role === 'system')
        .map((message) => message.content)
        .join('\n\n')
        .trim() || CHAT_SYSTEM;
    const turns = request.messages.filter((message) => message.role !== 'system');
    if (turns.length === 0) {
      throw new LlmProviderError('E_VALIDATION', 'The chat request has no messages.');
    }

    const user = turns
      .map((message) => {
        const speaker = message.role === 'assistant' ? 'Assistant' : 'User';
        return `${speaker}: ${message.content}`;
      })
      .join('\n\n');

    const result = await complete({
      model: options.model,
      system,
      user,
      maxOutputTokens: OPENAI_COMPATIBLE_MAX_TOKENS,
      // Required by CompletionRequest and unused here: sampling comes from options.
      temperature: 0,
    });
    return result.text;
  }

  return { id: options.id, label: options.label, complete, summarise, chat };
}
