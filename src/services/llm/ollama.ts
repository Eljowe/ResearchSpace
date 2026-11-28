/**
 * Local (Ollama) provider.
 *
 * Ollama runs on this machine, so there is no key and no API base URL: the
 * renderer hands the assembled prompt to the Rust command `local_llm_complete`,
 * which owns the loopback HTTP call (Ollama's CORS policy rejects the Tauri
 * origin, and a local generation outlives the renderer's HTTP timeout). The
 * command reports an unreachable server, a missing model or a timeout as data,
 * which this adapter maps onto `LlmProviderError`.
 *
 * `LocalLlmPort` is injected so unit tests script every outcome and never
 * touch `invoke` or the network. The payload is validated here, before the
 * boundary, so a bad setting fails as `E_VALIDATION` instead of reaching Rust.
 */

import { briefSchema, type Brief } from '../../lib/brief/schema';
import {
  localLlmCompletePayloadSchema,
  type LocalLlmCompletePayload,
  type LocalLlmOutcome,
  type LocalLlmStatus,
} from '../contracts';
import { invoke } from '../ipc';
import { LlmProviderError, requestCancelledError } from './errors';
import type {
  ChatRequest,
  CompletionRequest,
  CompletionResult,
  FinishReason,
  LlmProvider,
  PromptBudget,
  SummariseRequest,
} from './provider';

/** Provider label; shared with the registry metadata so the two cannot drift. */
export const OLLAMA_LABEL = 'Local (Ollama)';

/** Ollama's default context window; the budget below fits an 8k model. */
export const OLLAMA_DEFAULT_NUM_CTX = 8192;

/** Output tokens one local call may ask for; the budget below reports it. */
const OLLAMA_MAX_OUTPUT_TOKENS = 2_500;

/**
 * What one local brief may use. An 8192-token window holds roughly 32,000
 * characters of input at 4 chars/token; eight sections at 2000 characters is
 * 16,000 characters (~4000 tokens), the 2500-token answer is another ~1000
 * words of JSON, and the instructions plus section headers leave headroom for
 * Ollama's own prompt template. Larger sections would be silently dropped.
 */
export const OLLAMA_PROMPT_BUDGET: PromptBudget = {
  sectionCharBudget: 2000,
  maxOutputTokens: OLLAMA_MAX_OUTPUT_TOKENS,
  // The real default `numCtx` this provider pins, not a provider-wide floor.
  contextTokens: 8_192,
};

/** Kept small: the summary path is not used by the brief pipeline. */
const SUMMARY_CHAR_BUDGET = 24_000;

const CHAT_SYSTEM =
  'You are a research assistant. Answer in plain prose, grounded in the material you are given.';

const SUMMARY_SYSTEM =
  'You summarise research papers. You return STRICT JSON only with keys tldr, sections, ' +
  'terms and openQuestions; every claim carries verbatim quotes copied from the supplied text.';

/** One local server status, as `local_llm_status` reports it. */
export type { LocalLlmStatus };

/**
 * The boundary this provider posts through. The default uses `invoke`; tests
 * inject a scripted port, and the Settings screen reads `status` directly.
 */
export interface LocalLlmPort {
  status(): Promise<LocalLlmStatus>;
  complete(input: LocalLlmCompletePayload): Promise<LocalLlmOutcome>;
}

/** Reads the local server status for the Settings screen. */
export function localLlmStatus(): Promise<LocalLlmStatus> {
  return invoke<LocalLlmStatus>('local_llm_status');
}

const ipcPort: LocalLlmPort = {
  status: () => localLlmStatus(),
  complete: (input) => invoke<LocalLlmOutcome>('local_llm_complete', input),
};

export interface OllamaProviderOptions {
  /** Ollama tag, e.g. `qwen3:4b`; sent as-is and bounded by the payload schema. */
  model: string;
  /** Context window pinned on every request; an 8k default fits the budget. */
  numCtx?: number;
  /** Injected transport; the default posts through the Rust command. */
  port?: LocalLlmPort;
}

/** A validation failure names the offending fields, never their values. */
function invalidPayloadMessage(paths: readonly string[]): string {
  const named = paths.filter((path) => path.length > 0);
  return named.length === 0
    ? 'The local model request is not valid.'
    : `The local model request is not valid (${named.join(', ')}). Check the model and budget settings.`;
}

/** Maps one outcome; every failure keeps the command's actionable message. */
function toCompletion(outcome: LocalLlmOutcome): CompletionResult {
  switch (outcome.status) {
    case 'ok': {
      const finishReason: FinishReason =
        outcome.finishReason === 'other' ? 'error' : outcome.finishReason;
      return { text: outcome.text, usage: outcome.usage, finishReason };
    }
    case 'unavailable':
      throw new LlmProviderError('E_LLM_UPSTREAM', outcome.message);
    case 'failed':
      throw new LlmProviderError(
        outcome.reason === 'timeout' ? 'E_LLM_TIMEOUT' : 'E_LLM_UPSTREAM',
        outcome.message,
      );
  }
}

/** A local server is untrusted like any other: parse, never trust the text. */
function parseBriefText(text: string): Brief {
  let candidate: unknown;
  try {
    candidate = JSON.parse(text);
  } catch {
    throw new LlmProviderError('E_LLM_UPSTREAM', 'The local model response was not valid JSON.');
  }

  const parsed = briefSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new LlmProviderError(
      'E_LLM_SCHEMA',
      'The local model response did not match the brief schema.',
    );
  }
  return parsed.data;
}

/**
 * Rejects as soon as the caller aborts, rather than waiting for the loopback
 * command, which has no cancellation channel back to Rust. The command keeps
 * running once started; only this caller stops waiting. `work` is a thunk so an
 * already-aborted call never starts the command at all.
 */
function untilAborted<T>(work: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work();
  if (signal.aborted) return Promise.reject(requestCancelledError());

  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      reject(requestCancelledError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    work().then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/**
 * A keyless provider backed by the Rust loopback command. Construction is
 * cheap and side-effect free; a bad model setting surfaces on the first call as
 * `E_VALIDATION` from the payload schema.
 */
export function createOllamaProvider(options: OllamaProviderOptions): LlmProvider {
  const port = options.port ?? ipcPort;
  const numCtx = options.numCtx ?? OLLAMA_DEFAULT_NUM_CTX;

  async function complete(request: CompletionRequest): Promise<CompletionResult> {
    // A caller that names a real model wins (regeneration passes the stored
    // brief's model, so an old brief is not regenerated by a model the user has
    // since switched to). A row stored before the provider exposed its model
    // carries "ollama", which is not an Ollama tag, so it falls back too.
    const requested = request.model.trim();
    const model = requested.length > 0 && requested !== 'ollama' ? requested : options.model;
    const payload = localLlmCompletePayloadSchema.safeParse({
      model,
      system: request.system,
      user: request.user,
      maxOutputTokens: request.maxOutputTokens,
      temperature: 0,
      numCtx,
    });
    if (!payload.success) {
      throw new LlmProviderError(
        'E_VALIDATION',
        invalidPayloadMessage(payload.error.issues.map((issue) => issue.path.join('.'))),
      );
    }

    return toCompletion(
      await untilAborted(() => port.complete(payload.data), request.signal),
    );
  }

  async function summarise(request: SummariseRequest): Promise<Brief> {
    const result = await complete({
      model: options.model,
      system: SUMMARY_SYSTEM,
      user: `Title: ${request.title}\n\n${request.text.slice(0, SUMMARY_CHAR_BUDGET)}`,
      maxOutputTokens: OLLAMA_MAX_OUTPUT_TOKENS,
      // Required by CompletionRequest and unused here: this adapter always
      // sends temperature 0 for cache-stable briefs.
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
      maxOutputTokens: OLLAMA_MAX_OUTPUT_TOKENS,
      // Required by CompletionRequest and unused here: sampling is fixed at 0.
      temperature: 0,
    });
    return result.text;
  }

  return {
    id: 'ollama',
    label: OLLAMA_LABEL,
    model: options.model,
    summarise,
    chat,
    complete,
    promptBudget: OLLAMA_PROMPT_BUDGET,
    promptProfile: 'local',
  };
}
