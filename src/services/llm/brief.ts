/**
 * Provider-agnostic brief generation with one validation retry.
 *
 * 1. Build the prompt and ask the provider for raw text.
 * 2. Validate against `src/lib/brief/schema.ts`.
 * 3. On failure, retry once with every validation issue named in the user turn.
 * 4. A second failure is `E_LLM_SCHEMA`; token usage from every attempt is
 *    returned either way so cost accounting never loses a call.
 *
 * Only the `LlmProvider` interface is used here, so any provider (mock today,
 * Anthropic/OpenAI/Google later) plugs in unchanged.
 */

import type { Brief } from '../../lib/brief/schema';
import {
  validateBriefCandidate,
  type BriefValidationError,
  type Result,
} from '../../lib/brief/validate';
import type { CompletionRequest, LlmProvider, TokenUsage } from './provider';
import { buildBriefPrompt, type BriefPromptSection, type BriefPromptSource } from './prompts';

export const DEFAULT_MAX_OUTPUT_TOKENS = 4000;

export const BRIEF_SYSTEM_PROMPT =
  'You summarise research papers. You return STRICT JSON only, and every claim ' +
  'you make carries verbatim quotes copied from the supplied section text.';

export interface BriefUsage {
  inputTokens: number;
  outputTokens: number;
}

export type BriefGenerationCode = 'E_LLM_SCHEMA';

export interface BriefGenerationError {
  code: BriefGenerationCode;
  /** User-facing message; no paper text or provider payload. */
  message: string;
  /** Every issue from the final attempt, with paths and rules. */
  issues: BriefValidationError[];
  /** Summed over all attempts, including failed ones. */
  usage: BriefUsage;
  attempts: number;
}

export interface GenerateBriefOptions {
  source: BriefPromptSource;
  sections: readonly BriefPromptSection[];
  /** Provider model id; defaults to the provider id for fixture providers. */
  model?: string;
  maxOutputTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
}

export interface GenerateBriefResult {
  brief: Brief;
  usage: BriefUsage;
  attempts: number;
}

function addUsage(total: BriefUsage | undefined, next: TokenUsage | undefined): BriefUsage {
  return {
    inputTokens: (total?.inputTokens ?? 0) + (next?.inputTokens ?? 0),
    outputTokens: (total?.outputTokens ?? 0) + (next?.outputTokens ?? 0),
  };
}

/**
 * The retry turn. Every issue line is repeated verbatim so the model can see
 * exactly which rule it broke; the prefix matches ARCHITECTURE section 8.
 */
export function buildBriefRetryTurn(issues: readonly BriefValidationError[]): string {
  const lines = issues.map((issue, index) => `${index + 1}. ${issue.line}`);
  return [
    'Your previous output failed validation:',
    ...lines,
    '',
    'Return the complete corrected brief as STRICT JSON only, with no prose and no code fence.',
    'Keep at least one verbatim quote per claim, copied exactly from that section text;',
    'if a claim has no verbatim quote in its section, drop that claim.',
  ].join('\n');
}

export async function generateBrief(
  provider: LlmProvider,
  options: GenerateBriefOptions,
): Promise<Result<GenerateBriefResult, BriefGenerationError>> {
  const { prompt } = buildBriefPrompt({ source: options.source, sections: options.sections });
  const sectionIds = options.sections.map((section) => section.id);

  const request: CompletionRequest = {
    model: options.model ?? provider.id,
    system: BRIEF_SYSTEM_PROMPT,
    user: prompt,
    maxOutputTokens: options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
    temperature: options.temperature ?? 0,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };

  const first = await provider.complete(request);
  const firstUsage = addUsage(undefined, first.usage);
  const firstCheck = validateBriefCandidate(first.text, { sectionIds });

  if (firstCheck.ok) {
    return {
      ok: true,
      value: { brief: firstCheck.value, usage: firstUsage, attempts: 1 },
    };
  }

  const retry = await provider.complete({
    ...request,
    user: `${request.user}\n\n${buildBriefRetryTurn(firstCheck.error)}`,
  });
  const usage = addUsage(firstUsage, retry.usage);
  const retryCheck = validateBriefCandidate(retry.text, { sectionIds });

  if (retryCheck.ok) {
    return { ok: true, value: { brief: retryCheck.value, usage, attempts: 2 } };
  }

  return {
    ok: false,
    error: {
      code: 'E_LLM_SCHEMA',
      message: 'The provider returned an invalid brief twice; try again or switch model.',
      issues: retryCheck.error,
      usage,
      attempts: 2,
    },
  };
}
