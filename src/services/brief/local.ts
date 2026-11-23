/**
 * Per-section brief generation for a local model (brief-local@1).
 *
 * A single whole-paper call asks a small model for every section at once; with
 * a 4B model that tends to emit one section and often fails a quote. This
 * runner asks for one section at a time, sequentially, through the same
 * `generateBrief` wrapper, then merges the successful section briefs and asks
 * for one paper-level tldr.
 *
 * Failure rules:
 * - a failed section is skipped; it never fails the whole brief,
 * - a failed tldr call falls back to the first per-section tldr and then to the
 *   first section summary,
 * - the merged brief is validated once; a validation failure is `E_LLM_SCHEMA`.
 *
 * Only the section text is sent; no prompt text is repeated in an error.
 */

import { z } from 'zod';
import {
  MAX_OPEN_QUESTIONS,
  MAX_TERMS,
  TLDR_MAX_WORDS,
  type Brief,
  type BriefSection,
  type BriefTerm,
} from '../../lib/brief/schema';
import {
  validateBriefCandidate,
  type BriefValidationError,
  type Result,
} from '../../lib/brief/validate';
import type { TruncationEntry } from '../../lib/brief/truncation';
import { wordCount } from '../../lib/text/sentences';
import { generateBrief, type BriefGenerationError, type BriefUsage } from '../llm/brief';
import type { BriefPromptSection, BriefPromptSource } from '../llm/prompts';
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

const TLDR_SYSTEM_PROMPT =
  'You summarise research papers. Return STRICT JSON only with one key, tldr.';

const NO_SECTION_MESSAGE =
  'The local model did not return a usable section; try again or switch model.';

const MERGE_MESSAGE = 'The local model returned an incomplete brief; try again or switch model.';

const tldrAnswerSchema = z.object({ tldr: z.string() });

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

/** The user turn for the paper-level tldr: title plus every kept section summary. */
function buildTldrUserTurn(title: string, sections: readonly BriefSection[]): string {
  return [
    `Paper title: ${title}`,
    '',
    'Section summaries:',
    ...sections.map((section) => `- ${section.summary}`),
    '',
    'Write one paragraph of at most 60 words that summarises the paper, grounded only in these section summaries.',
    'Return STRICT JSON only, with the single key tldr: {"tldr":"..."}.',
  ].join('\n');
}

function parseTldrAnswer(text: string): string | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }

  const parsed = tldrAnswerSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const trimmed = parsed.data.tldr.trim();
  return trimmed.length > 0 ? trimmed : undefined;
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

/**
 * Generate one brief section at a time, merge the successful ones in input
 * order, then ask for one paper-level tldr. Calls are sequential because this
 * path targets a local model, not a hosted one.
 */
export async function generateLocalBrief(
  provider: LlmProvider,
  options: GenerateLocalBriefOptions,
): Promise<Result<LocalBriefResult, BriefGenerationError>> {
  const sectionIds = options.sections.map((section) => section.id);
  const signal = options.signal === undefined ? {} : { signal: options.signal };

  let usage: BriefUsage = { inputTokens: 0, outputTokens: 0 };
  let attempts = 0;
  let lastIssues: BriefValidationError[] = [];
  const mergedSections: BriefSection[] = [];
  const terms: BriefTerm[] = [];
  const termKeys = new Set<string>();
  const openQuestions: string[] = [];
  const questionKeys = new Set<string>();
  const truncation: TruncationEntry[] = [];
  let firstSectionTldr: string | undefined;

  for (const section of options.sections) {
    const result = await generateBrief(provider, {
      source: options.source,
      sections: [section],
      model: options.model,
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

  // One extra call for a paper-level tldr. A failure here never fails the brief;
  // the fallbacks below keep the merged brief renderable.
  attempts += 1;
  let parsedTldr: string | undefined;
  try {
    const tldrResult = await provider.complete({
      model: options.model,
      system: TLDR_SYSTEM_PROMPT,
      user: buildTldrUserTurn(options.source.title, mergedSections),
      maxOutputTokens: 200,
      temperature: 0,
      ...signal,
    });
    usage = addUsage(usage, tldrResult.usage);
    parsedTldr = parseTldrAnswer(tldrResult.text);
  } catch (error) {
    if (options.signal?.aborted === true) throw error;
  }

  const firstSummary = mergedSections[0]?.summary;
  const brief: Brief = {
    tldr: chooseTldr(parsedTldr, firstSectionTldr, firstSummary),
    sections: mergedSections,
    terms,
    openQuestions,
    truncation,
  };

  const validated = validateBriefCandidate(JSON.stringify(brief), { sectionIds });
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
