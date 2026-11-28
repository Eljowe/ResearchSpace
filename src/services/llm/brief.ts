/**
 * Provider-agnostic brief generation with one validation retry.
 *
 * 1. Build the prompt and ask the provider for raw text.
 * 2. Validate against `src/lib/brief/schema.ts`.
 * 3. A rejected answer is offered to `salvageBriefCandidate`, which repairs or
 *    drops only the offending items. When little was lost (no section, at most
 *    a tenth of the claims) the repaired brief is accepted without a second
 *    paid call; otherwise the pipeline retries once as before and salvages the
 *    retry result too, keeping the better of the two.
 * 4. A length stop that cannot be rescued is `E_LLM_TRUNCATED` and is not
 *    retried: the same budget would truncate the answer again. A valid or
 *    salvaged brief is accepted even when the provider reports `length`. Any
 *    other final failure is `E_LLM_SCHEMA`; token usage from every attempt is
 *    returned either way so cost accounting never loses a call.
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
import { isLittleLoss, salvageBriefCandidate, type SalvageReport } from '../../lib/brief/salvage';
import type { TruncationEntry } from '../../lib/brief/truncation';
import {
  validateBriefCandidate,
  type BriefValidationError,
  type Result,
  type ValidateBriefOptions,
} from '../../lib/brief/validate';
import type { SectionRole } from '../../lib/text/sections';
import { contextBudgetError, withUsage } from './errors';
import type { CompletionRequest, CompletionResult, LlmProvider, TokenUsage } from './provider';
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

/**
 * Section roles keyed by section id, for the validator's result-kind rule. A
 * hand-built section carries no role, so the map can be empty and validation
 * keeps its pre-role outcome marker. Mirrors `readonly BriefPromptSection[]`
 * and also accepts the merged `BriefSection[]`, whose ids are the same.
 */
export function sectionRolesOf(
  sections: readonly { id: string; role?: SectionRole | undefined }[],
): ReadonlyMap<string, SectionRole> {
  const roles = new Map<string, SectionRole>();
  for (const section of sections) {
    if (section.role !== undefined) roles.set(section.id, section.role);
  }
  return roles;
}

/**
 * Strict validation, then the salvage pass. `brief` is non-null only when one
 * of them produced an answer the strict validator accepts; `issues` stays the
 * strict failure so a retry still names every broken rule.
 */
interface AttemptOutcome {
  brief: Brief | null;
  issues: BriefValidationError[];
  report: SalvageReport | null;
}

function settleAttempt(text: string, options: ValidateBriefOptions): AttemptOutcome {
  const strict = validateBriefCandidate(text, options);
  if (strict.ok) return { brief: strict.value, issues: [], report: null };

  const salvaged = salvageBriefCandidate(text, options);
  return salvaged.ok
    ? { brief: salvaged.value.brief, issues: strict.error, report: salvaged.value.report }
    : { brief: null, issues: strict.error, report: null };
}

function retainedClaims(brief: Brief): number {
  return brief.sections.reduce((total, section) => total + section.claims.length, 0);
}

function retainedQuotes(brief: Brief): number {
  return brief.sections.reduce(
    (total, section) =>
      total + section.claims.reduce((quotes, claim) => quotes + claim.quotes.length, 0),
    0,
  );
}

/**
 * The better of two salvageable attempts: more claims first, then more quotes.
 * A tie keeps the later attempt, because it is the one that answered the retry.
 */
function preferOutcome(first: AttemptOutcome, second: AttemptOutcome): AttemptOutcome {
  if (first.brief === null) return second;
  if (second.brief === null) return first;

  const claimDelta = retainedClaims(second.brief) - retainedClaims(first.brief);
  if (claimDelta !== 0) return claimDelta > 0 ? second : first;

  const quoteDelta = retainedQuotes(second.brief) - retainedQuotes(first.brief);
  return quoteDelta >= 0 ? second : first;
}

function briefResult(
  outcome: AttemptOutcome,
  attempts: number,
  usage: BriefUsage,
  promptVersion: string,
  truncation: TruncationEntry[],
): Result<GenerateBriefResult, BriefGenerationError> {
  if (outcome.brief === null) {
    return {
      ok: false,
      error: {
        code: 'E_LLM_SCHEMA',
        message: SCHEMA_MESSAGE,
        issues: outcome.issues,
        usage,
        attempts,
      },
    };
  }
  return {
    ok: true,
    value: { brief: outcome.brief, usage, attempts, promptVersion, truncation },
  };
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
  const validationOptions: ValidateBriefOptions = {
    sectionIds,
    ...(options.groundingText === undefined ? {} : { groundingText: options.groundingText }),
    // A detected role sharpens the result-kind rule for introduction and method
    // sections; an empty map (hand-built sections) keeps the wider marker.
    sectionRoles: sectionRolesOf(options.sections),
  };
  const firstOutcome = settleAttempt(firstText, validationOptions);

  // A repair that lost almost nothing is accepted at once: the user paid for
  // this answer, and a second call to re-word one short quote is not worth it.
  if (firstOutcome.brief !== null) {
    const littleLoss = firstOutcome.report === null || isLittleLoss(firstOutcome.report);
    if (littleLoss || first.finishReason === 'length') {
      return briefResult(firstOutcome, 1, firstUsage, promptVersion, truncation);
    }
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
        issues: firstOutcome.issues,
        usage: firstUsage,
        attempts: 1,
      },
    };
  }

  const retryTurn = isLocal
    ? buildLocalBriefRetryTurn(firstOutcome.issues)
    : buildBriefRetryTurn(firstOutcome.issues);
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
  const retryOutcome = settleAttempt(retryText, validationOptions);

  // Both attempts get the same treatment: a successful retry wins unless it
  // kept less than the first salvage, and a failed retry still leaves the first
  // salvage rather than losing a paid answer.
  const chosen = preferOutcome(firstOutcome, retryOutcome);
  if (chosen.brief !== null) return briefResult(chosen, 2, usage, promptVersion, truncation);

  return {
    ok: false,
    error:
      retry.finishReason === 'length'
        ? {
            code: 'E_LLM_TRUNCATED',
            message: TRUNCATED_MESSAGE,
            issues: retryOutcome.issues,
            usage,
            attempts: 2,
          }
        : {
            code: 'E_LLM_SCHEMA',
            message: SCHEMA_MESSAGE,
            issues: retryOutcome.issues,
            usage,
            attempts: 2,
          },
  };
}
