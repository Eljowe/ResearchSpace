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

export interface LlmProvider {
  readonly id: ProviderId;
  readonly label: string;
  summarise(request: SummariseRequest): Promise<Brief>;
  chat(request: ChatRequest): Promise<string>;
  /** Raw text completion, used by the brief pipeline and its retry wrapper. */
  complete(request: CompletionRequest): Promise<CompletionResult>;
}
