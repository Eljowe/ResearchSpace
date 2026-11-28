/**
 * Native Anthropic Messages provider (TASKS M2-05).
 *
 * Anthropic is not OpenAI-compatible: it posts `{ model, max_tokens, messages,
 * system? }` to `/v1/messages`, authenticates with `x-api-key` plus a version
 * header, and answers with `content[0].text` instead of
 * `choices[0].message.content`. This adapter speaks that protocol directly;
 * retries, timeouts, and the error taxonomy come from `./http`.
 *
 * Key handling: the API key lives in the instance, is sent only in the
 * `x-api-key` header, and is never placed in a message, an error, or a log.
 * Errors carry a code and a fixed sentence, never the response body.
 */

import { briefSchema, type Brief } from '../../lib/brief/schema';
import {
  LLM_RETRY_DELAYS_MS,
  LLM_TIMEOUT_MS,
  missingApiKeyError,
  postJson,
  resolveFetch,
  upstreamError,
  type FetchLike,
} from './http';
import { LlmProviderError } from './errors';
import type {
  ChatRequest,
  CompletionRequest,
  CompletionResult,
  FinishReason,
  LlmProvider,
  SummariseRequest,
  TokenUsage,
} from './provider';

/** The Messages endpoint; Anthropic has no configurable base URL in this app. */
export const ANTHROPIC_MESSAGES_URL = 'https://api.anthropic.com/v1/messages';
/** Pinned API version, as Anthropic requires a literal date in this header. */
export const ANTHROPIC_VERSION = '2023-06-01';
/**
 * Fallback output budget when a request omits `maxOutputTokens`: the fixed cap
 * this adapter sent before it honoured the request, used by `chat` and the
 * summary path.
 */
export const ANTHROPIC_MAX_TOKENS = 4096;
/**
 * Largest `max_tokens` this adapter will send to Anthropic. The ceiling exists
 * so a runaway budget cannot turn into a runaway bill; current Claude models
 * allow 16,000 output tokens, and a per-model table is the future fix.
 */
export const ANTHROPIC_MAX_OUTPUT_TOKENS = 16_000;
export const ANTHROPIC_TIMEOUT_MS = LLM_TIMEOUT_MS;
export const ANTHROPIC_RETRY_DELAYS_MS: readonly number[] = LLM_RETRY_DELAYS_MS;

/** Kept small: the summary path is not used by the brief pipeline. */
const SUMMARY_CHAR_BUDGET = 24_000;

/**
 * Used when a completion request carries no system turn of its own. The brief
 * pipeline supplies `BRIEF_SYSTEM_PROMPT`, which already states the contract;
 * this line keeps a bare `complete()` honest about the expected output.
 */
export const ANTHROPIC_STRICT_JSON_SYSTEM =
  'You return STRICT JSON only, matching the requested schema. Every claim carries ' +
  'verbatim quotes copied from the supplied text.';

const SUMMARY_SYSTEM =
  'You summarise research papers. You return STRICT JSON only with keys tldr, sections, ' +
  'terms and openQuestions; every claim carries verbatim quotes copied from the supplied text.';

const CHAT_SYSTEM =
  'You are a research assistant. Answer in plain prose, grounded in the material you are given.';

export type AnthropicRole = 'user' | 'assistant';

export interface AnthropicMessage {
  role: AnthropicRole;
  content: string;
}

/** The JSON body posted to `/v1/messages`. */
export interface AnthropicRequestBody {
  model: string;
  /** The request's own budget via `anthropicMaxTokens`; always sent. */
  max_tokens: number;
  messages: AnthropicMessage[];
  /** Omitted only when the caller passes no system text at all. */
  system?: string;
}

export interface AnthropicOptions {
  /** Default model; a request's own `model` wins. */
  model: string;
  /** Caller-supplied key; never stored in settings or echoed back up. */
  apiKey: string;
  fetchImpl?: FetchLike;
  /** Overrides the 1s/2s/4s backoff; tests pass zeros. */
  retryDelaysMs?: readonly number[];
  timeoutMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * The `max_tokens` one request may send: its own budget, clamped to
 * `ANTHROPIC_MAX_OUTPUT_TOKENS`, or `ANTHROPIC_MAX_TOKENS` when it names none.
 * The lower bound of 1 keeps a zero or negative value from being sent at all.
 */
export function anthropicMaxTokens(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested)) return ANTHROPIC_MAX_TOKENS;
  return Math.min(ANTHROPIC_MAX_OUTPUT_TOKENS, Math.max(1, Math.round(requested)));
}

/**
 * `content[0].text`, or a typed shape error with no payload text. Anthropic
 * answers with a block array; the brief flow only needs the first text block.
 */
function readContent(body: unknown): string {
  if (!isRecord(body)) {
    throw upstreamError('The provider response was not a JSON object (expected a message).');
  }

  const content = body['content'];
  if (!Array.isArray(content) || content.length === 0) {
    throw upstreamError('The provider response had no content[] block (expected content[0]).');
  }

  const first: unknown = content[0];
  if (!isRecord(first) || typeof first['text'] !== 'string') {
    throw upstreamError('The provider response had no string content[0].text.');
  }

  return first['text'];
}

function readUsage(body: unknown): TokenUsage | undefined {
  if (!isRecord(body)) return undefined;
  const usage = body['usage'];
  if (!isRecord(usage)) return undefined;

  const input = usage['input_tokens'];
  const output = usage['output_tokens'];
  const inputTokens = typeof input === 'number' && Number.isFinite(input) ? input : undefined;
  const outputTokens = typeof output === 'number' && Number.isFinite(output) ? output : undefined;
  if (inputTokens === undefined && outputTokens === undefined) return undefined;

  return { inputTokens: inputTokens ?? 0, outputTokens: outputTokens ?? 0 };
}

function readFinishReason(body: unknown): FinishReason | undefined {
  if (!isRecord(body)) return undefined;
  const reason = body['stop_reason'];
  if (reason === 'end_turn' || reason === 'stop_sequence') return 'stop';
  if (reason === 'max_tokens') return 'length';
  return undefined;
}

/** The brief wrapper always supplies a system turn; a blank one gets the default. */
function systemFor(system: string): string {
  const trimmed = system.trim();
  return trimmed.length > 0 ? trimmed : ANTHROPIC_STRICT_JSON_SYSTEM;
}

/**
 * A provider instance. Construction is cheap and side-effect free; a missing
 * key surfaces on the first call as `E_LLM_AUTH` before any network request.
 */
export function createAnthropicProvider(options: AnthropicOptions): LlmProvider {
  const fetchImpl = resolveFetch(options.fetchImpl);
  const retryDelays = options.retryDelaysMs ?? ANTHROPIC_RETRY_DELAYS_MS;
  const timeoutMs = options.timeoutMs ?? ANTHROPIC_TIMEOUT_MS;

  async function post(
    messages: AnthropicMessage[],
    system: string,
    model: string,
    maxOutputTokens: number | undefined,
    signal: AbortSignal | undefined,
  ): Promise<{ body: unknown }> {
    if (options.apiKey.trim().length === 0) throw missingApiKeyError('Anthropic');

    const requestBody: AnthropicRequestBody = {
      model: model.trim().length > 0 ? model : options.model,
      max_tokens: anthropicMaxTokens(maxOutputTokens),
      messages,
      system: systemFor(system),
    };

    const result = await postJson({
      url: ANTHROPIC_MESSAGES_URL,
      headers: {
        'content-type': 'application/json',
        'x-api-key': options.apiKey,
        'anthropic-version': ANTHROPIC_VERSION,
      },
      body: requestBody,
      label: 'Anthropic',
      fetchImpl,
      retryDelaysMs: retryDelays,
      timeoutMs,
      ...(signal === undefined ? {} : { signal }),
    });

    return { body: result.body };
  }

  function parseBriefText(text: string): Brief {
    let candidate: unknown;
    try {
      candidate = JSON.parse(text);
    } catch {
      throw upstreamError('The provider response was not valid JSON.');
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
    const { body } = await post(
      [{ role: 'user', content: request.user }],
      request.system,
      request.model,
      request.maxOutputTokens,
      request.signal,
    );

    const text = readContent(body);
    const usage = readUsage(body);
    const finishReason = readFinishReason(body);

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
      maxOutputTokens: ANTHROPIC_MAX_TOKENS,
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
    const turns: AnthropicMessage[] = request.messages
      .filter((message) => message.role !== 'system')
      .map((message) => ({
        role: message.role === 'assistant' ? 'assistant' : 'user',
        content: message.content,
      }));
    if (turns.length === 0) {
      throw new LlmProviderError('E_VALIDATION', 'The chat request has no messages.');
    }

    const { body } = await post(turns, system, options.model, undefined, undefined);
    return readContent(body);
  }

  return {
    id: 'anthropic',
    label: 'Anthropic',
    model: options.model,
    complete,
    summarise,
    chat,
    // Conservative provider-level floor, not a model fact: the smallest window
    // any model this provider serves offers today.
    promptBudget: { contextTokens: 200_000 },
  };
}
