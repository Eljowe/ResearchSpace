import type { Brief } from '../../lib/brief/schema';

/**
 * The brief contract lives in `src/lib/brief/schema.ts` (pure, zod only).
 * It is re-exported here so existing consumers keep a single import site for
 * provider-facing types.
 */

export {
  briefSchema,
  briefSectionSchema,
  claimKindSchema,
  claimQuoteSchema,
  claimSchema,
  termSchema,
} from '../../lib/brief/schema';
export type {
  Brief,
  BriefSection,
  BriefTerm,
  Claim,
  ClaimKind,
  ClaimQuote,
} from '../../lib/brief/schema';

export type ProviderId = 'mock' | 'anthropic' | 'openai' | 'google' | 'ollama' | 'opencode';

export interface SummariseRequest {
  sourceId: string;
  title: string;
  /** Normalized full text of the document. */
  text: string;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ChatRequest {
  messages: ChatMessage[];
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export type FinishReason = 'stop' | 'length' | 'error';

/**
 * A single raw completion. The text is untrusted: callers validate it against
 * the brief schema before use. `usage` is optional so providers or fixtures
 * that cannot report it stay simple; cost accounting treats it as zero.
 */
export interface CompletionRequest {
  model: string;
  system: string;
  user: string;
  maxOutputTokens: number;
  /** Briefs use 0. */
  temperature: number;
  signal?: AbortSignal;
}

export interface CompletionResult {
  text: string;
  usage?: TokenUsage;
  finishReason?: FinishReason;
}

/**
 * What a provider can take in one brief call. A provider may set any subset:
 * `sectionCharBudget` is a uniform cap (a small local model), `maxOutputTokens`
 * overrides the pipeline's default, and `contextTokens` lets the pipeline share
 * a total section budget instead.
 */
export interface PromptBudget {
  sectionCharBudget?: number;
  maxOutputTokens?: number;
  /**
   * Conservative provider-level floor for the context window: the smallest
   * window any model this provider serves offers today, not a per-model value.
   * Per-model metadata is future work (`docs/DECISIONS.md`). Absent means the
   * shared default total budget and no preflight.
   */
  contextTokens?: number;
}

/**
 * `local` asks for one prompt profile rather than another: the local prompt and
 * per-section runner will follow; absent means the standard brief prompt.
 */
export type PromptProfile = 'local';

export interface LlmProvider {
  readonly id: ProviderId;
  readonly label: string;
  /**
   * The model this instance was configured with. Callers that have no model of
   * their own (the brief pipeline's default) use it instead of `id`, which is a
   * provider name and not a model id. Absent for fixtures that do not name one.
   */
  readonly model?: string;
  summarise(request: SummariseRequest): Promise<Brief>;
  chat(request: ChatRequest): Promise<string>;
  /** Raw text completion, used by the brief pipeline and its retry wrapper. */
  complete(request: CompletionRequest): Promise<CompletionResult>;
  /**
   * Present when the provider's context window cannot take the default prompt
   * and output budget, e.g. a local model. Absent means the shared defaults.
   */
  readonly promptBudget?: PromptBudget;
  /**
   * `local` selects the numbered-sentence prompt and citation resolver; absent
   * means the standard brief prompt.
   */
  readonly promptProfile?: PromptProfile;
}
