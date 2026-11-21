import { z } from 'zod';

/**
 * The brief contract. Everything crossing the LLM boundary is parsed with
 * this schema — a claim without at least one verbatim quote is invalid.
 */

export const claimKindSchema = z.enum(['method', 'result', 'claim', 'limitation']);

export const claimQuoteSchema = z.object({
  /** Verbatim source text; the anchor resolver must be able to find it. */
  text: z.string().min(1),
  page: z.number().int().positive().optional(),
});

export const claimSchema = z.object({
  id: z.string().min(1),
  text: z.string().min(1),
  kind: claimKindSchema,
  quotes: z.array(claimQuoteSchema).min(1),
});

export const briefSectionSchema = z.object({
  sectionId: z.string().min(1),
  summary: z.string(),
  claims: z.array(claimSchema),
});

export const briefSchema = z.object({
  tldr: z.string(),
  sections: z.array(briefSectionSchema).min(1),
  terms: z.array(
    z.object({
      term: z.string().min(1),
      definition: z.string().optional(),
    }),
  ),
  openQuestions: z.array(z.string()),
});

export type ClaimKind = z.infer<typeof claimKindSchema>;
export type ClaimQuote = z.infer<typeof claimQuoteSchema>;
export type Claim = z.infer<typeof claimSchema>;
export type BriefSection = z.infer<typeof briefSectionSchema>;
export type Brief = z.infer<typeof briefSchema>;

export type ProviderId = 'mock' | 'anthropic' | 'openai' | 'ollama';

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

export interface LlmProvider {
  readonly id: ProviderId;
  readonly label: string;
  summarise(request: SummariseRequest): Promise<Brief>;
  chat(request: ChatRequest): Promise<string>;
}
