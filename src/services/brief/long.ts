/**
 * Per-section ("long document") brief generation (brief-long@1).
 *
 * A paper whose whole text does not fit one prompt is briefed one section at a
 * time: each promptable section is sent alone through
 * `prompts/brief.long.v1.md`, validated, and retried once with the failing
 * lines. A section that fails twice is skipped, never failing the whole brief.
 * The surviving summaries and claim texts are then condensed into one final
 * `brief@4` synthesis call that supplies the paper-level fields (`tldr`,
 * `overview`, `tags`, terms, open questions); its sections are discarded.
 *
 * Structure mirrors `local.ts`: sequential calls, per-section claim ids scoped
 * as `<sectionId>:c<n>`, summed usage and attempts, and no paper text in an
 * error message. A synthesis that fails twice fails the brief as
 * `E_LLM_SCHEMA`; a brief with no surviving section fails as `E_BRIEF_INPUT`.
 */

import type { Brief, BriefSection } from '../../lib/brief/schema';
import type { TruncationEntry } from '../../lib/brief/truncation';
import {
  validateBriefCandidate,
  type BriefValidationCode,
  type BriefValidationError,
  type Result,
} from '../../lib/brief/validate';
import { validateLongSection } from '../../lib/brief/longSection';
import { buildBriefRetryTurn, generateBrief, type BriefUsage } from '../llm/brief';
import { withUsage } from '../llm/errors';
import type {
  CompletionRequest,
  CompletionResult,
  LlmProvider,
  TokenUsage,
} from '../llm/provider';
import {
  LONG_PROMPT_VERSION,
  LONG_SECTION_MAX_OUTPUT_TOKENS,
  buildLongSectionPrompt,
  type BriefPromptSection,
  type BriefPromptSource,
} from '../llm/prompts';

export interface GenerateLongBriefOptions {
  source: BriefPromptSource;
  sections: readonly BriefPromptSection[];
  model: string;
  signal?: AbortSignal;
}

/** Why a section was dropped after two attempts. */
export type LongSectionSkipCode = BriefValidationCode | 'E_LLM_SCHEMA' | 'E_LLM_TRUNCATED';

export interface SkippedSection {
  sectionId: string;
  code: LongSectionSkipCode;
}

export interface LongBriefResult {
  brief: Brief;
  usage: BriefUsage;
  attempts: number;
  promptVersion: string;
  /** Sections the section prompt had to cut, with the characters actually sent. */
  truncation: TruncationEntry[];
  /** Sections skipped after two failed attempts, in input order. */
  skipped: SkippedSection[];
}

export interface LongBriefError {
  code: 'E_LLM_SCHEMA' | 'E_BRIEF_INPUT';
  /** User-facing; never contains paper text or provider payload. */
  message: string;
  issues: BriefValidationError[];
  /** Summed over every attempt, including failed ones. */
  usage: BriefUsage;
  attempts: number;
}

const LONG_SECTION_SYSTEM_PROMPT =
  'You summarise one section of a research paper. You return STRICT JSON only, ' +
  'and every claim carries verbatim quotes copied from the section text.';

const NO_SECTION_MESSAGE =
  'No section of this paper produced a usable summary; try again or switch model.';

const SYNTHESIS_MESSAGE =
  'The paper-level summary could not be generated from the section summaries; ' +
  'try again or switch model.';

const MERGE_MESSAGE = 'The per-section brief could not be assembled; try again or switch model.';

function addUsage(total: BriefUsage, next: TokenUsage | undefined): BriefUsage {
  return {
    inputTokens: total.inputTokens + (next?.inputTokens ?? 0),
    outputTokens: total.outputTokens + (next?.outputTokens ?? 0),
  };
}

/**
 * Runs one section attempt, attaching the usage earlier sections consumed when
 * the provider throws, so the failed run still reports that spend.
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

/** Sections this runner prompts: references and empty sections carry no claim. */
function promptableSections(sections: readonly BriefPromptSection[]): BriefPromptSection[] {
  return sections.filter(
    (section) => section.kind !== 'references' && section.text.trim().length > 0,
  );
}

/** The condensed text one kept section contributes to the synthesis prompt. */
function condensedText(section: BriefSection): string {
  return [section.summary, ...section.claims.map((claim) => claim.text)].join('\n');
}

/**
 * Generate a per-section brief. Calls are sequential: this path exists for
 * documents that do not fit one prompt, not for throughput.
 */
export async function generateLongBrief(
  provider: LlmProvider,
  options: GenerateLongBriefOptions,
): Promise<Result<LongBriefResult, LongBriefError>> {
  const signal = options.signal === undefined ? {} : { signal: options.signal };
  let usage: BriefUsage = { inputTokens: 0, outputTokens: 0 };
  let attempts = 0;
  const sections: BriefSection[] = [];
  const truncation: TruncationEntry[] = [];
  const skipped: SkippedSection[] = [];

  for (const section of promptableSections(options.sections)) {
    const build = buildLongSectionPrompt({ source: options.source, section });
    const request: CompletionRequest = {
      model: options.model,
      system: LONG_SECTION_SYSTEM_PROMPT,
      user: build.prompt,
      maxOutputTokens: LONG_SECTION_MAX_OUTPUT_TOKENS,
      temperature: 0,
      ...signal,
    };

    const first = await completeCarryingUsage(provider, request, usage);
    attempts += 1;
    usage = addUsage(usage, first.usage);
    const firstCheck = validateLongSection(first.text, {
      sectionId: section.id,
      groundingText: section.text,
    });

    if (firstCheck.ok) {
      sections.push(firstCheck.value);
      truncation.push(...build.truncation);
      continue;
    }

    // A length stop means the model ran out of budget mid-answer; the same
    // budget would truncate the retry, so the section is skipped like the
    // single-call path's `E_LLM_TRUNCATED`.
    if (first.finishReason === 'length') {
      skipped.push({ sectionId: section.id, code: 'E_LLM_TRUNCATED' });
      continue;
    }

    const retry = await completeCarryingUsage(
      provider,
      {
        ...request,
        user: `${request.user}\n\n${buildBriefRetryTurn(firstCheck.error)}`,
      },
      usage,
    );
    attempts += 1;
    usage = addUsage(usage, retry.usage);
    const retryCheck = validateLongSection(retry.text, {
      sectionId: section.id,
      groundingText: section.text,
    });

    if (retryCheck.ok) {
      sections.push(retryCheck.value);
      truncation.push(...build.truncation);
      continue;
    }

    skipped.push({ sectionId: section.id, code: retryCheck.error[0]?.code ?? 'E_LLM_SCHEMA' });
  }

  if (sections.length === 0) {
    return {
      ok: false,
      error: {
        code: 'E_BRIEF_INPUT',
        message: NO_SECTION_MESSAGE,
        issues: [],
        usage,
        attempts,
      },
    };
  }

  // The synthesis sees condensed text only: each kept summary plus its claim
  // texts, never the paper body. It answers the paper-level fields and its own
  // sections are discarded.
  const synthesisSections: BriefPromptSection[] = sections.map((section) => {
    const text = condensedText(section);
    return { id: section.sectionId, charStart: 0, charEnd: text.length, text };
  });
  const synthesisGrounding = [
    options.source.title,
    options.source.abstract ?? '',
    ...synthesisSections.map((section) => section.text),
  ].join('\n');

  let synthesis: Awaited<ReturnType<typeof generateBrief>>;
  try {
    synthesis = await generateBrief(provider, {
      source: options.source,
      sections: synthesisSections,
      model: options.model,
      groundingText: synthesisGrounding,
      ...signal,
    });
  } catch (error) {
    // The synthesis call can fail before any answer (a context preflight, an
    // aborted request); the section calls that already ran still count.
    throw withUsage(error, usage);
  }
  if (!synthesis.ok) {
    return {
      ok: false,
      error: {
        code: 'E_LLM_SCHEMA',
        message: SYNTHESIS_MESSAGE,
        issues: synthesis.error.issues,
        usage: addUsage(usage, synthesis.error.usage),
        attempts: attempts + synthesis.error.attempts,
      },
    };
  }

  attempts += synthesis.value.attempts;
  usage = addUsage(usage, synthesis.value.usage);

  const paper = synthesis.value.brief;
  const brief: Brief = {
    tldr: paper.tldr,
    ...(paper.overview === undefined ? {} : { overview: paper.overview }),
    sections,
    ...(paper.tags === undefined ? {} : { tags: paper.tags }),
    terms: paper.terms,
    openQuestions: paper.openQuestions,
    truncation,
  };

  const validated = validateBriefCandidate(brief, {
    sectionIds: sections.map((section) => section.sectionId),
    groundingText: synthesisGrounding,
  });
  if (!validated.ok) {
    return {
      ok: false,
      error: {
        code: 'E_LLM_SCHEMA',
        message: MERGE_MESSAGE,
        issues: validated.error,
        usage,
        attempts,
      },
    };
  }

  return {
    ok: true,
    value: {
      brief: validated.value,
      usage,
      attempts,
      promptVersion: LONG_PROMPT_VERSION,
      truncation,
      skipped,
    },
  };
}
