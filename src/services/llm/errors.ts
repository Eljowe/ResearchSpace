/**
 * LLM error taxonomy (ARCHITECTURE section 11).
 *
 * A leaf module on purpose: adapters, the HTTP transport, and the registry all
 * need this error, and keeping it here stops `registry -> adapter -> http ->
 * registry` from becoming an import cycle (which crashed at module init).
 */

/** LLM failures use the taxonomy in `docs/ARCHITECTURE.md` section 11. */
export type LlmErrorCode =
  | 'E_LLM_AUTH'
  | 'E_LLM_RATE_LIMIT'
  | 'E_LLM_TIMEOUT'
  | 'E_LLM_SCHEMA'
  | 'E_LLM_CONTEXT'
  /** A reachable endpoint answered with something unusable (shape, status, network). */
  | 'E_LLM_UPSTREAM'
  /** Not a provider failure: an inconsistent settings value. */
  | 'E_VALIDATION';

/**
 * Safe-to-show context for a failure: a provider label and numbers the provider
 * stated (limits, token counts). Never prompt text, never a raw response body.
 */
export interface LlmErrorDetails {
  /** Provider label, e.g. `Anthropic`. */
  provider?: string;
  /** A context or output limit the provider reported, in tokens. */
  limitTokens?: number;
  /** The prompt size the provider reported, in tokens. */
  promptTokens?: number;
  /** How many sections the prompt carried; a budget refusal uses this. */
  sections?: number;
  /** Prompt or section size in characters; a budget refusal uses this. */
  characters?: number;
}

/** Token usage a failed attempt still consumed, for cost accounting. */
export interface LlmTokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export class LlmProviderError extends Error {
  readonly code: LlmErrorCode;
  /** Optional, already-safe extras; see `LlmErrorDetails`. */
  readonly details: LlmErrorDetails | undefined;
  /**
   * Tokens a failed attempt consumed. Only set when an earlier attempt in the
   * same run succeeded, so a caller can still account for the spend.
   */
  readonly usage: LlmTokenUsage | undefined;

  constructor(
    code: LlmErrorCode,
    message: string,
    details?: LlmErrorDetails,
    usage?: LlmTokenUsage,
  ) {
    super(message);
    this.name = 'LlmProviderError';
    this.code = code;
    this.details = details;
    this.usage = usage;
  }
}

/**
 * The taxonomy has no cancellation code. A caller-cancelled request is a
 * provider error with its own sentence so it never reads as a timeout and is
 * never retried.
 */
export function requestCancelledError(): LlmProviderError {
  return new LlmProviderError('E_LLM_UPSTREAM', 'The provider request was cancelled.');
}

/**
 * Attaches usage a previous attempt consumed to a thrown provider error,
 * summing with any usage the error already carries. Non-provider errors are
 * returned unchanged: there is nowhere safe to store the number.
 */
export function withUsage(error: unknown, usage: LlmTokenUsage): unknown {
  if (!(error instanceof LlmProviderError)) return error;
  const previous = error.usage;
  const total =
    previous === undefined
      ? usage
      : {
          inputTokens: previous.inputTokens + usage.inputTokens,
          outputTokens: previous.outputTokens + usage.outputTokens,
        };
  return new LlmProviderError(error.code, error.message, error.details, total);
}

/** The usage a failed call still consumed, when the error could carry it. */
export function usageOf(error: unknown): LlmTokenUsage | undefined {
  return error instanceof LlmProviderError ? error.usage : undefined;
}

/** The numbers a prompt-budget refusal may state; never prompt text. */
export interface ContextBudgetDetails {
  /** Provider label, when one is known. */
  provider?: string;
  /** How many sections the prompt carried. */
  sections: number;
  /** Characters of prompt or section text, depending on the check. */
  characters: number;
  /** Estimated tokens the same text occupies. */
  tokens: number;
  /** The provider context window the check used, in tokens. */
  contextTokens?: number;
}

/**
 * A prompt that this app's own budget says cannot fit. Wording is
 * provider-agnostic because the caller may catch it before any request; the
 * transport-worded version in `http.ts` covers rejections an endpoint reports.
 */
export function contextBudgetError(details: ContextBudgetDetails): LlmProviderError {
  const sized =
    details.contextTokens === undefined
      ? ` (${details.sections} sections, about ${details.tokens} input tokens)`
      : ` (${details.tokens} input tokens for a ${details.contextTokens}-token context)`;
  return new LlmProviderError(
    'E_LLM_CONTEXT',
    `This paper does not fit the model's context window${sized}. Choose a model with a larger context, or generate the brief per section once that option is available.`,
    {
      sections: details.sections,
      characters: details.characters,
      promptTokens: details.tokens,
      ...(details.provider === undefined ? {} : { provider: details.provider }),
      ...(details.contextTokens === undefined ? {} : { limitTokens: details.contextTokens }),
    },
  );
}
