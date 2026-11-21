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

export class LlmProviderError extends Error {
  readonly code: LlmErrorCode;

  constructor(code: LlmErrorCode, message: string) {
    super(message);
    this.name = 'LlmProviderError';
    this.code = code;
  }
}
