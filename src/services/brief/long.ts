/**
 * Per-section ("long document") brief generation (brief-long@1).
 *
 * A paper whose whole text does not fit one prompt is briefed one section at a
 * time: each promptable section is sent alone through
 * `prompts/brief.long.v1.md`, validated, and retried once with the failing
 * lines. A section that fails twice is skipped, never failing the whole brief.
 * A section over the per-section character budget is split into overlapping
 * chunks (`lib/brief/chunkSection`), each briefed the same way, and the
 * surviving chunk answers are merged with overlap claims deduplicated; only
 * a section still uncovered after the maximum number of chunks records a
 * truncation.
 * The surviving summaries and claim texts are then condensed into one final
 * `brief@4` synthesis call that supplies the paper-level fields (`tldr`,
 * `overview`, `tags`, terms, open questions); its sections are discarded.
 *
 * Structure mirrors `local.ts`: sequential calls, per-section claim ids scoped
 * as `<sectionId>:c<n>`, summed usage and attempts, and no paper text in an
 * error message. A synthesis that fails twice fails the brief as
 * `E_LLM_SCHEMA`; a brief with no surviving section fails as `E_BRIEF_INPUT`.
 */

import { mergeChunkSections, splitSectionIntoChunks } from '../../lib/brief/chunkSection';
import type { Brief, BriefSection } from '../../lib/brief/schema';
import { MAX_BRIEF_WARNINGS } from '../../lib/brief/schema';
import {
  isLittleLoss,
  salvageBriefCandidate,
  salvageSectionCandidate,
  type SalvageReport,
} from '../../lib/brief/salvage';
import type { TruncationEntry } from '../../lib/brief/truncation';
import {
  validateBriefCandidate,
  type BriefValidationCode,
  type BriefValidationError,
  type Result,
} from '../../lib/brief/validate';
import { validateLongSection } from '../../lib/brief/longSection';
import { withoutBackMatter } from '../../lib/text/sections';
import { buildBriefRetryTurn, generateBrief, sectionRolesOf, type BriefUsage } from '../llm/brief';
import { withUsage } from '../llm/errors';
import type { CompletionRequest, CompletionResult, LlmProvider, TokenUsage } from '../llm/provider';
import {
  LONG_PROMPT_VERSION,
  LONG_SECTION_MAX_OUTPUT_TOKENS,
  SECTION_CHAR_BUDGET,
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

/**
 * Sections this runner prompts: back matter is left out (`withoutBackMatter`
 * also keeps the abstract and front matter), and an empty section carries no
 * claim.
 */
function promptableSections(sections: readonly BriefPromptSection[]): BriefPromptSection[] {
  return withoutBackMatter(sections).filter((section) => section.text.trim().length > 0);
}

/** The condensed text one kept section contributes to the synthesis prompt. */
function condensedText(section: BriefSection): string {
  return [section.summary, ...section.claims.map((claim) => claim.text)].join('\n');
}

interface SectionOutcome {
  section: BriefSection | null;
  issues: BriefValidationError[];
  report: SalvageReport | null;
}

interface ChunkAttemptResult {
  section: BriefSection | null;
  /** Why the chunk was dropped; `null` when `section` survived. */
  code: LongSectionSkipCode | null;
  warnings: string[];
  truncation: TruncationEntry[];
}

/**
 * Strict validation, then the salvage pass, for one section answer. A valid
 * salvage may be accepted without the retry when it lost little; `issues` is
 * the strict failure, so a retry still names every broken rule.
 */
function settleSection(text: string, section: BriefPromptSection): SectionOutcome {
  const options = {
    sectionId: section.id,
    groundingText: section.text,
    ...(section.role === undefined ? {} : { sectionRole: section.role }),
  };
  const strict = validateLongSection(text, options);
  if (strict.ok) return { section: strict.value, issues: [], report: null };

  const salvaged = salvageSectionCandidate(text, options);
  return salvaged.ok
    ? { section: salvaged.value.section, issues: strict.error, report: salvaged.value.report }
    : { section: null, issues: strict.error, report: null };
}

function sectionClaimCount(section: BriefSection): number {
  return section.claims.length;
}

function sectionQuoteCount(section: BriefSection): number {
  return section.claims.reduce((total, claim) => total + claim.quotes.length, 0);
}

/** More claims first, then more quotes; a tie keeps the retry's answer. */
function preferSection(first: SectionOutcome, second: SectionOutcome): SectionOutcome {
  if (first.section === null) return second;
  if (second.section === null) return first;

  const claimDelta = sectionClaimCount(second.section) - sectionClaimCount(first.section);
  if (claimDelta !== 0) return claimDelta > 0 ? second : first;
  const quoteDelta = sectionQuoteCount(second.section) - sectionQuoteCount(first.section);
  return quoteDelta >= 0 ? second : first;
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
  const warnings: string[] = [];

  /**
   * One promptable section (or one chunk of it): one call, one paid retry
   * when the first answer needs it. Usage and attempts accumulate into the
   * totals above exactly as the inline loop did.
   */
  async function runSectionChunk(promptSection: BriefPromptSection): Promise<ChunkAttemptResult> {
    const build = buildLongSectionPrompt({ source: options.source, section: promptSection });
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
    const firstOutcome = settleSection(first.text, promptSection);

    // A section repair that lost little is accepted without the paid retry.
    if (firstOutcome.section !== null) {
      const littleLoss = firstOutcome.report === null || isLittleLoss(firstOutcome.report);
      if (littleLoss || first.finishReason === 'length') {
        return {
          section: firstOutcome.section,
          code: null,
          warnings: firstOutcome.report?.warnings ?? [],
          truncation: build.truncation,
        };
      }
    }

    // A length stop means the model ran out of budget mid-answer; the same
    // budget would truncate the retry, so the section is skipped like the
    // single-call path's `E_LLM_TRUNCATED`.
    if (first.finishReason === 'length') {
      return { section: null, code: 'E_LLM_TRUNCATED', warnings: [], truncation: build.truncation };
    }

    const retry = await completeCarryingUsage(
      provider,
      {
        ...request,
        user: `${request.user}\n\n${buildBriefRetryTurn(firstOutcome.issues)}`,
      },
      usage,
    );
    attempts += 1;
    usage = addUsage(usage, retry.usage);
    const retryOutcome = settleSection(retry.text, promptSection);

    // A failed retry still leaves the first salvage rather than dropping a
    // section whose evidence could be repaired.
    const chosen = preferSection(firstOutcome, retryOutcome);
    if (chosen.section !== null) {
      return {
        section: chosen.section,
        code: null,
        warnings: chosen.report?.warnings ?? [],
        truncation: build.truncation,
      };
    }

    return {
      section: null,
      code: retryOutcome.issues[0]?.code ?? 'E_LLM_SCHEMA',
      warnings: [],
      truncation: build.truncation,
    };
  }

  for (const section of promptableSections(options.sections)) {
    const plan = splitSectionIntoChunks(section.text, { maxChars: SECTION_CHAR_BUDGET });

    if (plan.chunks.length === 1) {
      const outcome = await runSectionChunk(section);
      if (outcome.section !== null) {
        sections.push(outcome.section);
        warnings.push(...outcome.warnings);
        truncation.push(...outcome.truncation);
      } else {
        skipped.push({ sectionId: section.id, code: outcome.code ?? 'E_LLM_SCHEMA' });
      }
      continue;
    }

    const surviving: BriefSection[] = [];
    let lastErrorCode: LongSectionSkipCode = 'E_LLM_SCHEMA';
    for (const chunk of plan.chunks) {
      const chunkSection: BriefPromptSection = {
        id: section.id,
        ...(section.kind === undefined ? {} : { kind: section.kind }),
        ...(section.role === undefined ? {} : { role: section.role }),
        charStart: section.charStart + chunk.charStart,
        charEnd: section.charStart + chunk.charEnd,
        text: chunk.text,
      };
      const outcome = await runSectionChunk(chunkSection);
      if (outcome.section !== null) {
        surviving.push(outcome.section);
        warnings.push(...outcome.warnings);
      } else if (outcome.code !== null) {
        lastErrorCode = outcome.code;
      }
    }

    if (surviving.length === 0) {
      skipped.push({ sectionId: section.id, code: lastErrorCode });
      continue;
    }

    sections.push(mergeChunkSections(section.id, surviving));
    if (plan.truncated) {
      truncation.push({
        sectionId: section.id,
        charsSent: plan.charsCovered,
        charsTotal: section.text.length,
      });
    }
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
  const keptWarnings = [...new Set(warnings)].slice(0, MAX_BRIEF_WARNINGS);
  let brief: Brief = {
    tldr: paper.tldr,
    ...(paper.overview === undefined ? {} : { overview: paper.overview }),
    sections,
    ...(paper.tags === undefined ? {} : { tags: paper.tags }),
    terms: paper.terms,
    openQuestions: paper.openQuestions,
    truncation,
    ...(keptWarnings.length === 0 ? {} : { warnings: keptWarnings }),
  };

  const mergeOptions = {
    sectionIds: sections.map((section) => section.sectionId),
    groundingText: synthesisGrounding,
    // The role came from the detected heading, not from the model's answer, so
    // the merge check applies the same strict rule the section check did.
    sectionRoles: sectionRolesOf(options.sections),
  };
  const validated = validateBriefCandidate(brief, mergeOptions);
  if (!validated.ok) {
    // The assembled brief can still fail on a paper-level item the synthesis
    // added (an ungrounded tag, an over-long tldr). Repair what can be repaired
    // instead of discarding every section call that already succeeded.
    const salvaged = salvageBriefCandidate(brief, mergeOptions);
    if (!salvaged.ok) {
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
    brief = salvaged.value.brief;
  }

  return {
    ok: true,
    value: {
      brief,
      usage,
      attempts,
      promptVersion: LONG_PROMPT_VERSION,
      truncation,
      skipped,
    },
  };
}
