/**
 * Per-section brief generation for a local model (brief-local@2).
 *
 * A single whole-paper call asks a small model for every section at once; with
 * a 4B model that tends to emit one section and often fails a quote. This
 * runner asks for one section at a time, sequentially, through the same
 * `generateBrief` wrapper, then merges the successful section briefs and asks
 * one synthesis call for the paper-level fields.
 *
 * v2 changes:
 * - each section answer is validated with that section's text as grounding, so
 *   the v4 outcome and copied-number rules apply exactly as on the hosted path;
 * - `prompts/brief.local.synthesis.v2.md` asks for `tldr`, `overview` and
 *   `tags` in one call, replacing the old tldr-only inline turn;
 * - `overview` and `tags` are extras: when the final merge validation rejects
 *   them (a tag that is not a study type and not in the title or abstract), the
 *   tags are dropped and the validation is retried, then the overview, and the
 *   base brief is the last resort. A stray tag must not cost a runnable brief.
 *
 * Failure rules:
 * - a failed section is skipped; it never fails the whole brief,
 * - a failed synthesis call falls back to the first per-section tldr and then
 *   to the first section summary, and contributes no overview or tags,
 * - the merged brief is validated once (with the drop-invalid-extras retries
 *   above); a failure of the plain merge is `E_LLM_SCHEMA`.
 *
 * Only the section text and summaries are sent; no prompt text is repeated in
 * an error.
 */

import { z } from 'zod';
import {
  MAX_OPEN_QUESTIONS,
  MAX_TAGS,
  MAX_TERMS,
  TLDR_MAX_WORDS,
  MAX_BRIEF_WARNINGS,
  overviewSchema,
  tagSchema,
  type Brief,
  type BriefOverview,
  type BriefSection,
  type BriefTerm,
} from '../../lib/brief/schema';
import { salvageBriefCandidate } from '../../lib/brief/salvage';
import {
  validateBriefCandidate,
  type BriefValidationError,
  type Result,
} from '../../lib/brief/validate';
import type { TruncationEntry } from '../../lib/brief/truncation';
import { wordCount } from '../../lib/text/sentences';
import { withoutBackMatter, type SectionRole } from '../../lib/text/sections';
import {
  generateBrief,
  sectionRolesOf,
  type BriefGenerationError,
  type BriefUsage,
} from '../llm/brief';
import {
  LOCAL_SYNTHESIS_MAX_OUTPUT_TOKENS,
  buildLocalSynthesisPrompt,
  type BriefPromptSection,
  type BriefPromptSource,
} from '../llm/prompts';
import type { LlmProvider, TokenUsage } from '../llm/provider';

export interface GenerateLocalBriefOptions {
  source: BriefPromptSource;
  sections: readonly BriefPromptSection[];
  model: string;
  signal?: AbortSignal;
}

export interface LocalBriefResult {
  brief: Brief;
  usage: BriefUsage;
  attempts: number;
  /** Sections the prompt had to cut, with the characters actually sent. */
  truncation: TruncationEntry[];
}

export const LOCAL_SYNTHESIS_SYSTEM_PROMPT =
  'You summarise research papers. Return STRICT JSON only with keys tldr, overview and tags.';

const NO_SECTION_MESSAGE =
  'The local model did not return a usable section; try again or switch model.';

const MERGE_MESSAGE = 'The local model returned an incomplete brief; try again or switch model.';

/**
 * The synthesis answer, split so one bad field cannot discard the others: the
 * tldr is taken when it is a string, and `overview` and `tags` each pass or
 * fail their own schema. `parseSynthesisAnswer` trims and caps the tldr.
 */
const synthesisShapeSchema = z.object({
  tldr: z.unknown().optional(),
  overview: z.unknown().optional(),
  tags: z.unknown().optional(),
});

interface LocalSynthesis {
  tldr?: string;
  overview?: BriefOverview;
  tags?: string[];
}

function addUsage(total: BriefUsage, next: TokenUsage | undefined): BriefUsage {
  return {
    inputTokens: total.inputTokens + (next?.inputTokens ?? 0),
    outputTokens: total.outputTokens + (next?.outputTokens ?? 0),
  };
}

/**
 * Keep the first `maxWords` words, counted with the validator's own `wordCount`
 * so a capped tldr can never exceed the schema bound.
 */
function capWords(text: string, maxWords: number): string {
  const trimmed = text.trim();
  if (trimmed.length === 0 || wordCount(trimmed) <= maxWords) return trimmed;

  const kept: string[] = [];
  let counted = 0;
  for (const word of trimmed.split(/\s+/)) {
    const next = counted + wordCount(word);
    if (kept.length > 0 && next > maxWords) break;
    kept.push(word);
    counted = next;
  }
  return kept.join(' ');
}

/** First definition wins: a later duplicate term is skipped. */
function collectTerms(target: BriefTerm[], seen: Set<string>, terms: readonly BriefTerm[]): void {
  for (const term of terms) {
    if (target.length >= MAX_TERMS) return;
    const key = term.term.trim().toLowerCase();
    if (key.length === 0 || seen.has(key)) continue;
    seen.add(key);
    target.push(term);
  }
}

function collectQuestions(target: string[], seen: Set<string>, questions: readonly string[]): void {
  for (const question of questions) {
    if (target.length >= MAX_OPEN_QUESTIONS) return;
    const key = question.trim().toLowerCase();
    if (key.length === 0 || seen.has(key)) continue;
    seen.add(key);
    target.push(question);
  }
}

/**
 * Parse the synthesis answer field by field. A missing or malformed field is
 * dropped alone: the tldr still reaches `chooseTldr`, and an invalid tag array
 * costs only the tags, never the brief.
 */
function parseSynthesisAnswer(text: string): LocalSynthesis {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return {};
  }

  const shape = synthesisShapeSchema.safeParse(value);
  if (!shape.success) return {};

  const tldr =
    typeof shape.data.tldr === 'string' && shape.data.tldr.trim().length > 0
      ? shape.data.tldr.trim()
      : undefined;
  const overview = overviewSchema.safeParse(shape.data.overview);
  const tags = z.array(tagSchema).max(MAX_TAGS).safeParse(shape.data.tags);

  return {
    ...(tldr === undefined ? {} : { tldr }),
    ...(overview.success ? { overview: overview.data } : {}),
    ...(tags.success && tags.data.length > 0 ? { tags: tags.data } : {}),
  };
}

/** Parsed tldr, then the first per-section tldr, then the first section summary. */
function chooseTldr(
  parsed: string | undefined,
  firstSectionTldr: string | undefined,
  firstSummary: string | undefined,
): string {
  if (parsed !== undefined) {
    const capped = capWords(parsed, TLDR_MAX_WORDS);
    if (capped.length > 0) return capped;
  }
  if (firstSectionTldr !== undefined) {
    const capped = capWords(firstSectionTldr, TLDR_MAX_WORDS);
    if (capped.length > 0) return capped;
  }
  return capWords(firstSummary ?? '', TLDR_MAX_WORDS);
}

/** The base brief plus whatever paper-level extras the synthesis produced. */
function mergeCandidate(base: Brief, extras: LocalSynthesis): Brief {
  return {
    ...base,
    ...(extras.overview === undefined ? {} : { overview: extras.overview }),
    ...(extras.tags === undefined ? {} : { tags: extras.tags }),
  };
}

/**
 * Merge validation with drop-invalid-extras: both extras first, then without
 * tags, then the plain base. The base was validated section by section, so it
 * is always the safe answer; a tag outside the title and abstract costs the
 * tags, not the brief, and an odd overview costs only the overview. If every
 * candidate still fails, the salvage pass repairs the most complete one before
 * the merge is reported as a failure.
 */
function validateMergedBrief(
  base: Brief,
  extras: LocalSynthesis,
  options: {
    sectionIds: readonly string[];
    groundingText: string;
    sectionRoles: ReadonlyMap<string, SectionRole>;
  },
): Result<Brief, BriefValidationError[]> {
  const candidates: Brief[] = [mergeCandidate(base, extras)];
  if (extras.tags !== undefined)
    candidates.push(mergeCandidate(base, { ...extras, tags: undefined }));
  candidates.push(base);

  let lastFailure: Result<Brief, BriefValidationError[]> | undefined;
  for (const candidate of candidates) {
    const checked = validateBriefCandidate(candidate, options);
    if (checked.ok) return checked;
    lastFailure = checked;
  }

  const salvaged = salvageBriefCandidate(candidates[0], options);
  if (salvaged.ok) return { ok: true, value: salvaged.value.brief };

  // `candidates` always ends with `base`, so a failure was recorded above.
  return lastFailure ?? validateBriefCandidate(base, options);
}

/**
 * Generate one brief section at a time, merge the successful ones in input
 * order, then ask for the paper-level tldr, overview and tags. Calls are
 * sequential because this path targets a local model, not a hosted one.
 */
export async function generateLocalBrief(
  provider: LlmProvider,
  options: GenerateLocalBriefOptions,
): Promise<Result<LocalBriefResult, BriefGenerationError>> {
  // Back matter is left out once, before ids, grounding and the loop, so the
  // section list a local model sees matches the hosted runners'.
  const sections = withoutBackMatter(options.sections);
  const sectionIds = sections.map((section) => section.id);
  const signal = options.signal === undefined ? {} : { signal: options.signal };
  // Title + abstract + section text: what the tag rule checks a term against.
  const groundingText = [
    options.source.title,
    options.source.abstract ?? '',
    ...sections.map((section) => section.text),
  ].join('\n');

  let usage: BriefUsage = { inputTokens: 0, outputTokens: 0 };
  let attempts = 0;
  let lastIssues: BriefValidationError[] = [];
  const mergedSections: BriefSection[] = [];
  const terms: BriefTerm[] = [];
  const termKeys = new Set<string>();
  const openQuestions: string[] = [];
  const questionKeys = new Set<string>();
  const truncation: TruncationEntry[] = [];
  const warnings: string[] = [];
  let firstSectionTldr: string | undefined;

  for (const section of sections) {
    const result = await generateBrief(provider, {
      source: options.source,
      sections: [section],
      model: options.model,
      // v2: the section's own text turns on E_BRIEF_KIND and E_BRIEF_NUMBER,
      // exactly like the hosted path. The quotes are app-written from the cited
      // sentences, so a copied metric is grounded by construction; an invented
      // number fails and the section is skipped, which is the honest outcome.
      groundingText: section.text,
      ...signal,
    });

    if (!result.ok) {
      attempts += result.error.attempts;
      usage = addUsage(usage, result.error.usage);
      lastIssues = result.error.issues;
      continue;
    }

    attempts += result.value.attempts;
    usage = addUsage(usage, result.value.usage);

    const produced = result.value.brief.sections[0];
    if (produced === undefined) continue;

    // A single-section answer restarts its claim ids at c1, so scope them to
    // the input section before merging, exactly like `regenerateBriefSection`.
    mergedSections.push({
      ...produced,
      sectionId: section.id,
      claims: produced.claims.map((claim) => ({ ...claim, id: `${section.id}:${claim.id}` })),
    });
    if (firstSectionTldr === undefined) firstSectionTldr = result.value.brief.tldr;
    collectTerms(terms, termKeys, result.value.brief.terms);
    collectQuestions(openQuestions, questionKeys, result.value.brief.openQuestions);
    truncation.push(...result.value.truncation);
    warnings.push(...(result.value.brief.warnings ?? []));
  }

  if (mergedSections.length === 0) {
    return {
      ok: false,
      error: {
        code: 'E_LLM_SCHEMA',
        message: NO_SECTION_MESSAGE,
        issues: lastIssues,
        usage,
        attempts,
      },
    };
  }

  // One extra call for the paper-level fields. A failure here never fails the
  // brief; the fallbacks below keep the merged brief renderable.
  attempts += 1;
  let synthesis: LocalSynthesis = {};
  try {
    const synthesisResult = await provider.complete({
      model: options.model,
      system: LOCAL_SYNTHESIS_SYSTEM_PROMPT,
      user: buildLocalSynthesisPrompt({ source: options.source, sections: mergedSections }),
      maxOutputTokens: LOCAL_SYNTHESIS_MAX_OUTPUT_TOKENS,
      temperature: 0,
      ...signal,
    });
    usage = addUsage(usage, synthesisResult.usage);
    synthesis = parseSynthesisAnswer(synthesisResult.text);
  } catch (error) {
    if (options.signal?.aborted === true) throw error;
  }

  const firstSummary = mergedSections[0]?.summary;
  const keptWarnings = [...new Set(warnings)].slice(0, MAX_BRIEF_WARNINGS);
  const brief: Brief = {
    tldr: chooseTldr(synthesis.tldr, firstSectionTldr, firstSummary),
    sections: mergedSections,
    terms,
    openQuestions,
    truncation,
    ...(keptWarnings.length === 0 ? {} : { warnings: keptWarnings }),
  };

  const validated = validateMergedBrief(brief, synthesis, {
    sectionIds,
    groundingText,
    // The detected role of each section, so the merge check keeps the strict
    // result-kind rule for introduction and method sections. The per-section
    // call already saw the same role through its own single-section prompt.
    sectionRoles: sectionRolesOf(sections),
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

  return { ok: true, value: { brief: validated.value, usage, attempts, truncation } };
}
