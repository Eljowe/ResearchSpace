/**
 * Provider-agnostic brief generation with one validation retry.
 *
 * 1. Build the prompt and ask the provider for raw text.
 * 2. Validate against `src/lib/brief/schema.ts`.
 * 3. On failure, retry once with every validation issue named in the user turn.
 * 4. A length stop that fails validation is `E_LLM_TRUNCATED` and is not
 *    retried: the same budget would truncate the answer again. A valid brief is
 *    accepted even when the provider reports `length`. Any other second
 *    failure is `E_LLM_SCHEMA`; token usage from every attempt is returned
 *    either way so cost accounting never loses a call.
 *
 * Only the `LlmProvider` interface is used here, so any provider (mock today,
 * Anthropic/OpenAI/Google later) plugs in unchanged.
 *
 * A provider with `promptProfile: 'local'` gets the numbered-sentence prompt:
 * the model answers with `cites` (sentence numbers) instead of quote text, and
 * every answer is rewritten through `resolveCitedQuotes` before validation.
 */

import { resolveCitedQuotes, type LocalSentenceIndex } from '../../lib/brief/citations';
import {
  CHARS_PER_TOKEN,
  allocateSectionChars,
  estimateTokens,
  totalCharBudget,
} from '../../lib/brief/promptBudget';
import type { Brief } from '../../lib/brief/schema';
import type { TruncationEntry } from '../../lib/brief/truncation';
import {
  validateBriefCandidate,
  type BriefValidationError,
  type Result,
} from '../../lib/brief/validate';
import { contextBudgetError, withUsage } from './errors';
import type {
  CompletionRequest,
  CompletionResult,
  LlmProvider,
  TokenUsage,
} from './provider';
import {
  SECTION_CHAR_BUDGET,
  buildBriefPrompt,
  type BriefPromptProfile,
  type BriefPromptSection,
  type BriefPromptSource,
} from './prompts';

/**
 * Output budget for one brief. A multi-section brief runs roughly 150-250
 * tokens per section once its JSON and verbatim quotes are counted, so the old
 * 4096-token budget cut longer papers off mid-object and the transport reported
 * the remainder as a schema failure. 12000 covers the section sets this app
 * generates; it is a request, not a promise, because the provider may cap it.
 */
export const DEFAULT_MAX_OUTPUT_TOKENS = 12_000;

export const BRIEF_SYSTEM_PROMPT =
  'You summarise research papers. You return STRICT JSON only, and every claim ' +
  'you make carries verbatim quotes copied from the supplied section text.';

export const LOCAL_BRIEF_SYSTEM_PROMPT =
  'You summarise research papers. You return STRICT JSON only, and every claim cites the ' +
  'numbers of the sentences that support it; the application copies them verbatim.';

export interface BriefUsage {
  inputTokens: number;
  outputTokens: number;
}

export type BriefGenerationCode = 'E_LLM_SCHEMA' | 'E_LLM_TRUNCATED';

const TRUNCATED_MESSAGE =
  'The provider answer was cut off at the output limit. Retry, or switch to a model with a larger output budget.';

const SCHEMA_MESSAGE = 'The provider returned an invalid brief twice; try again or switch model.';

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
/** Provider model id; a request's own `model` wins, then the configured one. */
  model?: string;
  /**
   * Title + abstract + section text, already concatenated. When supplied, the
   * v4 semantic checks (result outcome, stated numbers, grounded tags) run for
   * either profile. The local runner passes each section's own text here and
   * the full text for its final merge check.
   */
  groundingText?: string;
  maxOutputTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
}

export interface GenerateBriefResult {
  brief: Brief;
  usage: BriefUsage;
  attempts: number;
  /** Prompt version of the template that produced this brief. */
  promptVersion: string;
  /** Sections the prompt had to cut, with the characters actually sent. */
  truncation: TruncationEntry[];
}

function addUsage(total: BriefUsage | undefined, next: TokenUsage | undefined): BriefUsage {
  return {
    inputTokens: (total?.inputTokens ?? 0) + (next?.inputTokens ?? 0),
    outputTokens: (total?.outputTokens ?? 0) + (next?.outputTokens ?? 0),
  };
}

/**
 * Runs one attempt, attaching usage an earlier attempt already consumed when
 * the provider throws. The pipeline's failure then still reports that spend.
 */
async function completeCarryingUsage(
  provider: LlmProvider,
  request: CompletionRequest,
  carried: BriefUsage,
): Promise<CompletionResult> {
  try {
    return await provider.complete(request);
  } catch (error) {
    throw withUsage(error, carried);
  }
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

/**
 * The local retry turn. It names the same issues but asks for sentence numbers
 * again, so a small model is not nudged back into writing quote text. The last
 * two lines restate the v2 outcome and copied-number rules, because a local
 * section answer is now checked by the same semantic rules as a hosted one.
 */
export function buildLocalBriefRetryTurn(issues: readonly BriefValidationError[]): string {
  const lines = issues.map((issue, index) => `${index + 1}. ${issue.line}`);
  return [
    'Your previous output failed validation:',
    ...lines,
    '',
    'Return the complete corrected JSON only. For every claim, cites must list 1-3 ' +
      'sentence numbers shown in that section; do not write quote text. Drop a claim ' +
      'that has no supporting sentence.',
    'A result must cite a sentence that reports an outcome (a number, a percentage, ' +
      'a comparison, or "we find/show/observe/report"); otherwise use claim.',
    'Copy metric and value exactly from the cited sentences, or omit them.',
  ].join('\n');
}

/**
 * Rewrite a local answer so each claim's `cites` becomes `quotes` before
 * validation. Text that is not JSON is returned untouched so validation reports
 * the original problem.
 */
function withCitedQuotes(text: string, index: readonly LocalSentenceIndex[]): string {
  try {
    const parsed: unknown = JSON.parse(text);
    return JSON.stringify(resolveCitedQuotes(parsed, index));
  } catch {
    return text;
  }
}

export async function generateBrief(
  provider: LlmProvider,
  options: GenerateBriefOptions,
): Promise<Result<GenerateBriefResult, BriefGenerationError>> {
  const profile: BriefPromptProfile = provider.promptProfile === 'local' ? 'local' : 'standard';
  const isLocal = profile === 'local';
  const maxOutputTokens =
    options.maxOutputTokens ?? provider.promptBudget?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
  const uniformSectionBudget = provider.promptBudget?.sectionCharBudget;
  const contextTokens = provider.promptBudget?.contextTokens;

  // A uniform cap (the local profile, a scripted test) is a deliberate choice:
  // allocation and the preflight are skipped so that path is unchanged.
  let sectionCharBudgets: ReadonlyMap<string, number> | undefined;
  if (uniformSectionBudget === undefined) {
    const allocation = allocateSectionChars(
      options.sections.map((section) => ({ id: section.id, length: section.text.length })),
      totalCharBudget({
        ...(contextTokens === undefined ? {} : { contextTokens }),
        maxOutputTokens,
      }),
      { ceiling: SECTION_CHAR_BUDGET },
    );
    if (!allocation.ok) {
      const characters = options.sections.reduce((sum, section) => sum + section.text.length, 0);
      throw contextBudgetError({
        sections: allocation.error.sections,
        characters,
        tokens: Math.ceil(characters / CHARS_PER_TOKEN),
        ...(contextTokens === undefined ? {} : { contextTokens }),
      });
    }

    // When the allocation leaves every section at its own length or the uniform
    // ceiling, rendering is identical to the old 12,000 cap and the prompt keeps
    // its uniform note. Only a real cut needs the per-section map.
    const cuts = options.sections.some((section) => {
      const allocated = allocation.value.get(section.id) ?? SECTION_CHAR_BUDGET;
      return allocated < Math.min(section.text.length, SECTION_CHAR_BUDGET);
    });
    if (cuts) sectionCharBudgets = allocation.value;
  }

  const build = buildBriefPrompt({
    source: options.source,
    sections: options.sections,
    profile,
    ...(uniformSectionBudget === undefined ? {} : { sectionCharBudget: uniformSectionBudget }),
    ...(sectionCharBudgets === undefined ? {} : { sectionCharBudgets }),
  });
  const { prompt, promptVersion, truncation } = build;

  // The allocation budget subtracts an estimate; check the prompt actually
  // assembled before any HTTP so an oversized request fails as E_LLM_CONTEXT.
  if (uniformSectionBudget === undefined && contextTokens !== undefined) {
    const promptTokens = estimateTokens(prompt);
    if (promptTokens + maxOutputTokens > contextTokens) {
      throw contextBudgetError({
        sections: options.sections.length,
        characters: prompt.length,
        tokens: promptTokens,
        contextTokens,
      });
    }
  }

  const localIndex = build.localIndex ?? [];
  const sectionIds = options.sections.map((section) => section.id);

  const request: CompletionRequest = {
    model: options.model ?? provider.model ?? provider.id,
    system: isLocal ? LOCAL_BRIEF_SYSTEM_PROMPT : BRIEF_SYSTEM_PROMPT,
    user: prompt,
    // A caller's budget wins; a local model's smaller output budget is the
    // fallback before the shared default.
    maxOutputTokens,
    temperature: options.temperature ?? 0,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  };

  const first = await provider.complete(request);
  const firstUsage = addUsage(undefined, first.usage);
  const firstText = isLocal ? withCitedQuotes(first.text, localIndex) : first.text;
  const validationOptions = {
    sectionIds,
    ...(options.groundingText === undefined ? {} : { groundingText: options.groundingText }),
  };
  const firstCheck = validateBriefCandidate(firstText, validationOptions);

  if (firstCheck.ok) {
    return {
      ok: true,
      value: { brief: firstCheck.value, usage: firstUsage, attempts: 1, promptVersion, truncation },
    };
  }

  // A length stop means the model ran out of budget mid-answer. Retrying with
  // the same budget would truncate the same way, so this is terminal and has
  // its own code; a length stop whose text still validates was accepted above.
  if (first.finishReason === 'length') {
    return {
      ok: false,
      error: {
        code: 'E_LLM_TRUNCATED',
        message: TRUNCATED_MESSAGE,
        issues: firstCheck.error,
        usage: firstUsage,
        attempts: 1,
      },
    };
  }

  const retryTurn = isLocal
    ? buildLocalBriefRetryTurn(firstCheck.error)
    : buildBriefRetryTurn(firstCheck.error);
  const retry = await completeCarryingUsage(
    provider,
    {
      ...request,
      user: `${request.user}\n\n${retryTurn}`,
    },
    firstUsage,
  );
  const usage = addUsage(firstUsage, retry.usage);
  const retryText = isLocal ? withCitedQuotes(retry.text, localIndex) : retry.text;
  const retryCheck = validateBriefCandidate(retryText, validationOptions);

  if (retryCheck.ok) {
    return {
      ok: true,
      value: { brief: retryCheck.value, usage, attempts: 2, promptVersion, truncation },
    };
  }

  return {
    ok: false,
    error:
      retry.finishReason === 'length'
        ? {
            code: 'E_LLM_TRUNCATED',
            message: TRUNCATED_MESSAGE,
            issues: retryCheck.error,
            usage,
            attempts: 2,
          }
        : {
            code: 'E_LLM_SCHEMA',
            message: SCHEMA_MESSAGE,
            issues: retryCheck.error,
            usage,
            attempts: 2,
          },
  };
}
