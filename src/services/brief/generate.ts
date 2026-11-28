/**
 * The renderer-side brief generation job (TASKS M2-08, M2-09).
 *
 * Java/React pipeline, in the order ARCHITECTURE section 9 lists it for the
 * renderer runner:
 *
 * 1. Assemble the prompt from the detected sections: the title comes from the
 *    caller or the repository, the abstract from the stored metadata or the
 *    detected Abstract section, and ranges are context only.
 * 2. Ask the provider through `generateBrief`, which owns the one validation
 *    retry and sums token usage across attempts.
 * 3. Anchor every claim quote against the `DocIndex` (`anchorBrief`); a quote
 *    that cannot be located becomes an `orphan` row and the claim is kept.
 * 4. Compute coverage (pure, `lib/brief/coverage.ts`).
 * 5. Persist through the repository seam.
 *
 * Caching follows ARCHITECTURE section 10: the key is
 * `(contentHash, promptVersion, model)`, so a second call for the same paper,
 * prompt and model returns the stored brief without a provider call. The
 * SQLite implementation of the repository and the `briefs`/`anchors` tables are
 * deferred to the desktop shell; the in-memory repository implements the same
 * contract today (see the task report for the deviation).
 */

import type { DocIndex } from '../../lib/anchor/types';
import { evaluateMonthlyBudget } from '../../lib/brief/budget';
import type { ClaimAnchor, CoverageStats } from '../../lib/brief/coverage';
import { computeCoverage } from '../../lib/brief/coverage';
import type { Brief, BriefSection } from '../../lib/brief/schema';
import { mergeSalvageWarnings } from '../../lib/brief/salvage';
import type { TruncationEntry } from '../../lib/brief/truncation';
import type { BriefValidationError, Result } from '../../lib/brief/validate';
import type { BriefRecord, Repository } from '../../lib/db/types';
import type { SectionNode } from '../../lib/text/sections';
import { withoutBackMatter } from '../../lib/text/sections';
import { repository as memoryRepository } from '../../db/memory';
import { IpcError, type MonthUsage } from '../contracts';
import { invoke, isTauriRuntime } from '../ipc';
import { generateBrief, type BriefGenerationCode, type BriefUsage } from '../llm/brief';
import { usageOf } from '../llm/errors';
import type { LlmProvider } from '../llm/provider';
import {
  formatAuthors,
  formatTitle,
  formatYear,
  promptVersionForProfile,
  LONG_PROMPT_VERSION,
  type BriefPromptSection,
  type BriefPromptSource,
} from '../llm/prompts';
import { LlmProviderError, type LlmErrorCode } from '../llm/registry';
import { anchorBrief } from './anchor';
import { generateLocalBrief } from './local';
import { generateLongBrief, type SkippedSection } from './long';
import { createBriefStore, createBrowserBriefStore, type BriefStore } from './persistence';

/** Source metadata lookup; a caller-supplied repository satisfies it. */
export type BriefRepository = Pick<Repository, 'getSource'>;

/** Progress phases shown by the brief pane while generation runs. */
export type BriefGenerationPhase = 'prompt' | 'model' | 'grounding';

export type BriefPipelineCode =
  BriefGenerationCode | LlmErrorCode | 'E_BRIEF_INPUT' | 'E_LLM_PROVIDER' | 'E_LLM_BUDGET';

export interface BriefPipelineError {
  code: BriefPipelineCode;
  /** User-facing; never contains paper text or provider payload. */
  message: string;
  issues: BriefValidationError[];
}

export interface BriefCacheIdentity {
  contentHash: string;
  promptVersion: string;
  model: string;
}

export interface GroundedBriefReady extends BriefCacheIdentity {
  status: 'ready';
  brief: Brief;
  anchors: ClaimAnchor[];
  coverage: CoverageStats;
  usage: BriefUsage;
  attempts: number;
  /** ISO-8601 UTC. */
  createdAt: string;
  /** True when the provider was not called because the cache had the row. */
  cached: boolean;
  /** Set when this result came from a single-section regeneration. */
  regeneratedSectionId: string | null;
}

export interface GroundedBriefFailed extends BriefCacheIdentity {
  status: 'failed';
  error: BriefPipelineError;
  /** Summed over every attempt, including the failed one. */
  usage: BriefUsage;
  attempts: number;
}

export type GroundedBriefResult = GroundedBriefReady | GroundedBriefFailed;

/**
 * How a hosted brief is asked for:
 * - `auto` (default) makes one call, and falls back to the per-section path
 *   only when the single-call allocation cannot be made (`E_LLM_CONTEXT`),
 * - `single` always makes one call,
 * - `per-section` always briefs section by section.
 * A provider with `promptProfile: 'local'` keeps its own runner and ignores
 * this field.
 */
export type BriefGenerationMode = 'auto' | 'single' | 'per-section';

export interface GenerateGroundedBriefInput {
  sourceId: string;
  docIndex: DocIndex;
  sections: readonly BriefPromptSection[];
  provider: LlmProvider;
  /** Source metadata; looked up from the repository when omitted. */
  source?: BriefPromptSource;
  model?: string;
  /** How to ask for the brief; defaults to `auto`. See `BriefGenerationMode`. */
  mode?: BriefGenerationMode;
  /**
   * Source metadata lookup. When given without a `store`, persistence uses the
   * browser store over this repository, which is what the pipeline tests and
   * the browser build need.
   */
  repository?: Repository;
  /** Persistence/cache seam; defaults to the runtime store. */
  store?: BriefStore;
  /**
   * Skip the cache read and run the provider for the same
   * `(contentHash, promptVersion, model)` key, replacing the stored row. Initial
   * opens keep the cached path; a user-initiated Regenerate passes true.
   */
  force?: boolean;
  signal?: AbortSignal;
  onPhase?: (phase: BriefGenerationPhase) => void;
  now?: () => string;
}

export interface RegenerateSectionInput {
  /** The ready result whose section is being replaced. */
  existing: GroundedBriefReady;
  section: BriefPromptSection;
  /**
   * The full prompt section set the brief was generated from. The prompt
   * abstract falls back to the detected Abstract section, which is not
   * necessarily the section regenerated, so a caller with the original set
   * passes it to keep this run's abstract identical to the first. Defaults to
   * the single section.
   */
  sections?: readonly BriefPromptSection[];
  docIndex: DocIndex;
  provider: LlmProvider;
  sourceId: string;
  source?: BriefPromptSource;
  repository?: Repository;
  store?: BriefStore;
  signal?: AbortSignal;
  onPhase?: (phase: BriefGenerationPhase) => void;
  now?: () => string;
}

const SEGMENT_SEPARATOR = '\u0000';

/** Hex SHA-256 of a UTF-8 string. Web Crypto exists in WebView2 and Node 22. */
async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  let hex = '';
  for (const byte of new Uint8Array(digest)) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

/**
 * `contentHash = sha256(normText + "\0" + sectionRanges.join(",") + "\0" + abstract)`,
 * so a re-extraction, a different section set, or an abstract edit invalidates
 * the cached brief. The abstract is its own NUL segment, so appending text to
 * the body can never reproduce another paper's key.
 */
export async function briefContentHash(
  normText: string,
  sections: readonly BriefPromptSection[],
  abstract: string | null,
): Promise<string> {
  const ranges = sections.map((section) => `${section.charStart}-${section.charEnd}`).join(',');
  return sha256Hex(`${normText}${SEGMENT_SEPARATOR}${ranges}${SEGMENT_SEPARATOR}${abstract ?? ''}`);
}

/**
 * `paperFingerprint = sha256(title + "\0" + authors + "\0" + year)`, over the
 * same three rendered values the prompt interpolates. Those inputs are not part
 * of `contentHash`, so a library metadata edit would otherwise reuse a stored
 * brief written from the old details. The fingerprint is stored on the brief
 * body, never in the cache key: the reader compares it with the paper's current
 * details and flags the brief instead of silently regenerating it.
 */
export async function briefPaperFingerprint(source: BriefPromptSource): Promise<string> {
  const parts = [formatTitle(source.title), formatAuthors(source.authors), formatYear(source.year)];
  return sha256Hex(parts.join(SEGMENT_SEPARATOR));
}

/**
 * Title, abstract and every supplied section, joined once. The v4 prompt asks
 * for a study type or a term copied from this text, so the validator needs the
 * same text to check tags against.
 *
 * A prompt abstract that came from the abstract section is already inside that
 * section's text, so it is not joined a second time. One that came from stored
 * metadata is, because no section carries it.
 */
function groundingTextFor(
  source: BriefPromptSource,
  sections: readonly BriefPromptSection[],
  abstractSection: BriefPromptSection | null,
): string {
  const abstractInSections =
    abstractSection !== null && sections.some((section) => section.id === abstractSection.id);
  return [
    source.title,
    abstractInSections ? '' : (source.abstract ?? ''),
    ...sections.map((section) => section.text),
  ].join('\n');
}

interface ResolvedPromptSource {
  source: BriefPromptSource;
  /** The section whose text supplied the prompt abstract, or null. */
  abstractSection: BriefPromptSection | null;
}

/** The top-level section the detector labelled `abstract`, when it has text. */
function abstractSectionOf(
  sections: readonly BriefPromptSection[],
): BriefPromptSection | undefined {
  return sections.find(
    (candidate) => candidate.kind === 'abstract' && candidate.text.trim().length > 0,
  );
}

/**
 * The prompt abstract: the stored one, else the detected Abstract section's
 * text, else null (which the prompt renders as `Unknown`). A whitespace-only
 * stored abstract counts as none.
 */
export function promptAbstractFor(
  stored: string | null | undefined,
  sections: readonly BriefPromptSection[],
): string | null {
  if (stored !== null && stored !== undefined && stored.trim().length > 0) return stored;
  return abstractSectionOf(sections)?.text ?? null;
}

/**
 * The source a prompt is built from: the stored abstract wins, and an
 * abstract-less paper falls back to its detected Abstract section so the model
 * never sees `Unknown` while the PDF has one. `abstractSection` names the
 * section used, so the caller can keep it out of the grounding text twice.
 */
function resolvePromptSource(
  source: BriefPromptSource,
  sections: readonly BriefPromptSection[],
): ResolvedPromptSource {
  const stored = source.abstract ?? null;
  if (stored !== null && stored.trim().length > 0) {
    return { source, abstractSection: null };
  }

  const section = abstractSectionOf(sections);
  return {
    source: { ...source, abstract: section?.text ?? null },
    abstractSection: section ?? null,
  };
}

/* ------------------------------------------------------------ monthly budget */

/**
 * The current UTC month's stored brief usage. Fetched once per session because
 * the budget must not issue a database read before every click; a successful
 * run drops the cache, so the next check sees the brief it just stored. A failed
 * read is not cached, so a Retry reaches the command again.
 *
 * Browser mode has no persistent brief table, so the typed fallback says so
 * instead of reporting a made-up zero.
 */
let monthUsagePromise: Promise<MonthUsage> | null = null;

/** Drops the session cache; tests call this between cases. */
export function resetMonthlyUsageCache(): void {
  monthUsagePromise = null;
}

export function monthlyUsage(): Promise<MonthUsage> {
  if (!isTauriRuntime()) {
    return Promise.reject(
      new IpcError({
        code: 'E_VALIDATION',
        message: "This month's usage needs the desktop app.",
      }),
    );
  }

  if (monthUsagePromise === null) {
    monthUsagePromise = invoke<MonthUsage>('brief_usage_month').catch((error: unknown) => {
      monthUsagePromise = null;
      throw error;
    });
  }
  return monthUsagePromise;
}

/**
 * The refusal sentence when the configured budget cannot fund another run, or
 * null when the run may proceed. A zero budget means unlimited; browser mode has
 * no stored usage, so no check applies there.
 */
export async function budgetRefusalFor(budgetUsd: number): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  const budget = Number.isFinite(budgetUsd) && budgetUsd > 0 ? budgetUsd : 0;
  if (budget === 0) return null;

  const verdict = evaluateMonthlyBudget({ budgetUsd: budget, usage: await monthlyUsage() });
  return verdict.status === 'exceeded' ? verdict.message : null;
}

/** One detected section as a prompt section, text sliced from `docText`. */
export function briefPromptSectionFor(docText: string, section: SectionNode): BriefPromptSection {
  return {
    id: section.id,
    kind: section.kind,
    role: section.role,
    charStart: section.charStart,
    charEnd: section.charEnd,
    text: docText.slice(section.charStart, section.charEnd),
  };
}

/**
 * Top-level sections a brief may prompt. Nested subsections are already covered
 * by their parent's range, and back matter (references, acknowledgements,
 * appendices, contents) is left out so the model never spends a claim on a
 * bibliography entry. The abstract and front matter stay: `withoutBackMatter`
 * keeps both, and refuses to drop anything when the detector marked too much.
 */
export function buildPromptSections(
  docText: string,
  sections: readonly SectionNode[],
): BriefPromptSection[] {
  const topLevel = sections.filter(
    (section) => section.parent === null && section.charEnd > section.charStart,
  );
  return withoutBackMatter(topLevel).map((section) => briefPromptSectionFor(docText, section));
}

function resolveSource(
  sourceId: string,
  repo: BriefRepository,
  explicit: BriefPromptSource | undefined,
): BriefPromptSource {
  if (explicit !== undefined) return explicit;
  const record = repo.getSource(sourceId);
  if (record === undefined) return { title: sourceId };
  const storedAbstract = record.abstract ?? null;
  const source: BriefPromptSource = {
    title: record.title,
    authors: record.authors,
    abstract: storedAbstract !== null && storedAbstract.trim().length > 0 ? storedAbstract : null,
  };
  return record.year === null ? source : { ...source, year: record.year };
}

function failureCode(error: unknown): BriefPipelineError {
  if (error instanceof LlmProviderError) {
    return { code: error.code, message: error.message, issues: [] };
  }
  return {
    code: 'E_LLM_PROVIDER',
    message: error instanceof Error ? error.message : 'The provider call failed.',
    issues: [],
  };
}

function makeReady(
  record: {
    brief: Brief;
    anchors: ClaimAnchor[];
    coverage: CoverageStats;
    usage: BriefUsage;
    attempts: number;
    createdAt: string;
  },
  identity: BriefCacheIdentity,
  cached: boolean,
  regeneratedSectionId: string | null,
): GroundedBriefReady {
  return {
    status: 'ready',
    ...identity,
    brief: record.brief,
    anchors: record.anchors,
    coverage: record.coverage,
    usage: record.usage,
    attempts: record.attempts,
    createdAt: record.createdAt,
    cached,
    regeneratedSectionId,
  };
}

function addUsage(a: BriefUsage, b: BriefUsage): BriefUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
  };
}

function emptyUsage(): BriefUsage {
  return { inputTokens: 0, outputTokens: 0 };
}

/** Usage an attempt carried on the thrown error, or zero when it could not. */
function errorUsage(error: unknown): BriefUsage {
  const usage = usageOf(error);
  return usage === undefined
    ? emptyUsage()
    : { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens };
}

/** The shape every brief runner returns; the pipeline does not care which ran. */
interface GenerationOutcome {
  brief: Brief;
  usage: BriefUsage;
  attempts: number;
  truncation: TruncationEntry[];
  /** Only the per-section runner drops sections; the others leave it unset. */
  skipped?: SkippedSection[];
}

interface GenerationFailure {
  code: BriefPipelineCode;
  message: string;
  issues: BriefValidationError[];
  usage: BriefUsage;
  attempts: number;
}

/**
 * The floor shortfall (or the assembled-prompt preflight) that makes a
 * single-call brief impossible. Only this error triggers the `auto` fallback;
 * every other failure stays single-call.
 */
function isContextBudgetError(error: unknown): boolean {
  return error instanceof LlmProviderError && error.code === 'E_LLM_CONTEXT';
}

/**
 * The persistence seam for one run. A caller that still passes the shared
 * repository (the browser pipeline test) gets the browser store over it; a
 * caller with neither gets the store the runtime selects.
 */
function resolveStore(input: GenerateGroundedBriefInput | RegenerateSectionInput): BriefStore {
  if (input.store !== undefined) return input.store;
  if (input.repository !== undefined) return createBrowserBriefStore(input.repository);
  return createBriefStore();
}

/**
 * Persist without failing the pipeline. A locally opened PDF in the desktop
 * shell has no `sources` row, so the brief row's foreign key rejects the save;
 * the generated brief must still render. The error is logged, never shown with
 * paper text in it.
 */
async function persistBrief(store: BriefStore, record: BriefRecord): Promise<BriefRecord> {
  try {
    return await store.save(record);
  } catch (error) {
    console.error('The brief could not be persisted.', error);
    return record;
  }
}

/**
 * Run one prompt -> model -> anchor pass. `useCache` is false for section
 * regeneration, which must reach the provider even though the parent record
 * already occupies the cache key.
 */
async function runPipeline(
  input: GenerateGroundedBriefInput,
  options: { useCache: boolean },
): Promise<GroundedBriefResult> {
  const repo = input.repository ?? memoryRepository;
  const store = resolveStore(input);
  const storedSource = resolveSource(input.sourceId, repo, input.source);
  const { source, abstractSection } = resolvePromptSource(storedSource, input.sections);
  const isLocal = input.provider.promptProfile === 'local';
  const mode: BriefGenerationMode = input.mode ?? 'auto';
  const model = input.model ?? input.provider.model ?? input.provider.id;
  const createdAt = input.now === undefined ? new Date().toISOString() : input.now();
  const groundingText = groundingTextFor(source, input.sections, abstractSection);

  input.onPhase?.('prompt');
  const contentHash = await briefContentHash(
    input.docIndex.norm,
    input.sections,
    source.abstract ?? null,
  );
  // The local profile and a forced per-section run have a known prompt family
  // before the call; `auto` starts on the single-call key and switches only when
  // that call cannot be allocated.
  let identity: BriefCacheIdentity = {
    contentHash,
    promptVersion: isLocal
      ? promptVersionForProfile('local')
      : mode === 'per-section'
        ? LONG_PROMPT_VERSION
        : promptVersionForProfile(input.provider.promptProfile),
    model,
  };

  if (options.useCache) {
    const cached = await store.load(input.sourceId, identity);
    if (cached !== null) {
      return makeReady(cached, identity, true, null);
    }
  }

  input.onPhase?.('model');
  let generation: Result<GenerationOutcome, GenerationFailure>;
  try {
    if (isLocal) {
      generation = await generateLocalBrief(input.provider, {
        source,
        sections: input.sections,
        model,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
    } else if (mode === 'per-section') {
      generation = await generateLongBrief(input.provider, {
        source,
        sections: input.sections,
        model,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
    } else {
      try {
        generation = await generateBrief(input.provider, {
          source,
          sections: input.sections,
          model,
          groundingText,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        });
      } catch (error) {
        if (mode !== 'auto' || !isContextBudgetError(error)) throw error;

        // The single call cannot be allocated. A long brief may already exist
        // on its own cache key; check it before repeating the section calls.
        identity = { contentHash, promptVersion: LONG_PROMPT_VERSION, model };
        if (options.useCache) {
          const cached = await store.load(input.sourceId, identity);
          if (cached !== null) {
            return makeReady(cached, identity, true, null);
          }
        }
        generation = await generateLongBrief(input.provider, {
          source,
          sections: input.sections,
          model,
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        });
      }
    }
  } catch (error) {
    return {
      status: 'failed',
      ...identity,
      error: failureCode(error),
      usage: errorUsage(error),
      attempts: 1,
    };
  }

  if (!generation.ok) {
    return {
      status: 'failed',
      ...identity,
      error: {
        code: generation.error.code,
        message: generation.error.message,
        issues: generation.error.issues,
      },
      usage: generation.error.usage,
      attempts: generation.error.attempts,
    };
  }

  input.onPhase?.('grounding');
  const skipped = generation.value.skipped ?? [];
  // The paper's current prompt-only details, app-written next to the model's
  // answer: `contentHash` cannot see a title, author list or year edit.
  const paperFingerprint = await briefPaperFingerprint(source);
  const brief: Brief = {
    ...generation.value.brief,
    truncation: generation.value.truncation,
    paperFingerprint,
    // A section the long path dropped is stored, not forgotten: a brief that
    // silently omits one is the failure this field exists to remove.
    ...(skipped.length === 0 ? {} : { skipped }),
  };
  const anchors = anchorBrief(input.docIndex, brief);
  const coverage = computeCoverage(brief, anchors);

  const stored = await persistBrief(store, {
    id: '',
    sourceId: input.sourceId,
    contentHash: identity.contentHash,
    promptVersion: identity.promptVersion,
    model: identity.model,
    provider: input.provider.id,
    brief,
    anchors,
    coverage,
    usage: generation.value.usage,
    attempts: generation.value.attempts,
    createdAt,
  });

  // The run changed this month's stored usage; the next budget check must read
  // it again rather than reuse the session snapshot.
  resetMonthlyUsageCache();

  input.onPhase?.('grounding');
  return makeReady(stored, identity, false, null);
}

/**
 * Generate and ground one brief. The cache key is checked before the provider
 * call; a hit returns the stored row and reports `cached: true`. `force: true`
 * bypasses that read so a user-initiated regenerate reaches the provider and
 * replaces the row on the same key.
 */
export async function generateGroundedBrief(
  input: GenerateGroundedBriefInput,
): Promise<GroundedBriefResult> {
  return runPipeline(input, { useCache: input.force !== true });
}

/**
 * Regenerate one section: only its claims and anchors are replaced, every
 * other section keeps its claims and anchors, and the stored record keeps its
 * cache key (a regeneration is a new revision of the same brief).
 */
export async function regenerateBriefSection(
  input: RegenerateSectionInput,
): Promise<GroundedBriefResult> {
  const repo = input.repository ?? memoryRepository;
  const store = resolveStore(input);
  const storedSource = resolveSource(input.sourceId, repo, input.source);
  // The abstract fallback needs the whole section set: regenerating a body
  // section alone cannot see the paper's Abstract section. The grounding text
  // still sees only the regenerated section, so the quote check stays scoped.
  const contextSections = input.sections ?? [input.section];
  const { source, abstractSection } = resolvePromptSource(storedSource, contextSections);
  const identity: BriefCacheIdentity = {
    contentHash: input.existing.contentHash,
    promptVersion: input.existing.promptVersion,
    model: input.existing.model,
  };
  input.onPhase?.('prompt');
  input.onPhase?.('model');
  let generation;
  try {
    generation = await generateBrief(input.provider, {
      source,
      sections: [input.section],
      model: identity.model,
      groundingText: groundingTextFor(source, [input.section], abstractSection),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
  } catch (error) {
    return {
      status: 'failed',
      ...identity,
      error: failureCode(error),
      usage: addUsage(input.existing.usage, errorUsage(error)),
      attempts: input.existing.attempts + 1,
    };
  }

  if (!generation.ok) {
    return {
      status: 'failed',
      ...identity,
      error: {
        code: generation.error.code,
        message: generation.error.message,
        issues: generation.error.issues,
      },
      usage: addUsage(input.existing.usage, generation.error.usage),
      attempts: input.existing.attempts + generation.error.attempts,
    };
  }

  input.onPhase?.('grounding');
  // Claim ids are unique across the whole brief; a single-section generation
  // restarts at c1, so scope them to the section before merging.
  const revised = renameClaimIds(generation.value.brief, input.section.id);
  const sectionAnchors = anchorBrief(input.docIndex, revised);
  const section = revised.sections[0];
  if (section === undefined) {
    return {
      status: 'failed',
      ...identity,
      error: {
        code: 'E_BRIEF_INPUT',
        message: 'The provider returned no section for the regenerated text.',
        issues: [],
      },
      usage: addUsage(input.existing.usage, generation.value.usage),
      attempts: input.existing.attempts + generation.value.attempts,
    };
  }

  // `mergeSection` keeps every paper-level field of the stored brief, including
  // its `paperFingerprint`: one section's answer cannot speak for the paper's
  // title, authors or year, so a section regeneration never rewrites that value.
  // Its salvage note is replaced the same way its claims are; every other
  // section's note still describes that section's own repair.
  const mergedWarnings = mergeSalvageWarnings(
    input.existing.brief.warnings,
    generation.value.brief.warnings,
    section.sectionId,
  );
  const mergedBrief: Brief = {
    ...mergeSection(input.existing.brief, section),
    truncation: mergeTruncation(
      input.existing.brief.truncation,
      generation.value.truncation,
      section.sectionId,
    ),
    ...(mergedWarnings.length === 0 ? {} : { warnings: mergedWarnings }),
  };
  const mergedAnchors = [
    ...input.existing.anchors.filter((anchor) => anchor.sectionId !== section.sectionId),
    ...sectionAnchors,
  ];
  const coverage = computeCoverage(mergedBrief, mergedAnchors);
  const usage = addUsage(input.existing.usage, generation.value.usage);

  // Usage is accumulated on the brief row, so a section regenerated with a
  // different provider records the latest provider for the whole row. The
  // budget therefore attributes earlier tokens to that provider too.
  const stored = await persistBrief(store, {
    id: '',
    sourceId: input.sourceId,
    ...identity,
    provider: input.provider.id,
    brief: mergedBrief,
    anchors: mergedAnchors,
    coverage,
    usage,
    attempts: input.existing.attempts + generation.value.attempts,
    createdAt: input.existing.createdAt,
  });

  // The regeneration added usage to this month's stored total.
  resetMonthlyUsageCache();

  input.onPhase?.('grounding');
  return makeReady(stored, identity, false, section.sectionId);
}

function renameClaimIds(brief: Brief, sectionId: string): Brief {
  return {
    ...brief,
    sections: brief.sections.map((section) => ({
      ...section,
      sectionId,
      claims: section.claims.map((claim) => ({ ...claim, id: `${sectionId}:${claim.id}` })),
    })),
  };
}

function mergeSection(brief: Brief, replacement: BriefSection): Brief {
  const index = brief.sections.findIndex((section) => section.sectionId === replacement.sectionId);
  if (index === -1) return { ...brief, sections: [...brief.sections, replacement] };
  return {
    ...brief,
    sections: brief.sections.map((section, sectionIndex) =>
      sectionIndex === index ? replacement : section,
    ),
  };
}

/**
 * Regenerating one section replaces its truncation entry with what the new
 * prompt actually sent; every other section's entry is kept unchanged.
 */
function mergeTruncation(
  existing: readonly TruncationEntry[],
  replacement: readonly TruncationEntry[],
  sectionId: string,
): TruncationEntry[] {
  return [
    ...existing.filter((entry) => entry.sectionId !== sectionId),
    ...replacement.filter((entry) => entry.sectionId === sectionId),
  ];
}
