/**
 * The renderer-side brief generation job (TASKS M2-08, M2-09).
 *
 * Java/React pipeline, in the order ARCHITECTURE section 9 lists it for the
 * renderer runner:
 *
 * 1. Assemble the prompt from the detected sections (the source title comes
 *    from the repository, ranges are context only).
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
import type { BriefValidationError } from '../../lib/brief/validate';
import type { BriefRecord, Repository } from '../../lib/db/types';
import type { SectionNode } from '../../lib/text/sections';
import { repository as memoryRepository } from '../../db/memory';
import { IpcError, type MonthUsage } from '../contracts';
import { invoke, isTauriRuntime } from '../ipc';
import { generateBrief, type BriefGenerationCode, type BriefUsage } from '../llm/brief';
import type { LlmProvider } from '../llm/provider';
import {
  promptVersionForProfile,
  type BriefPromptSection,
  type BriefPromptSource,
} from '../llm/prompts';
import { LlmProviderError, type LlmErrorCode } from '../llm/registry';
import { anchorBrief } from './anchor';
import { generateLocalBrief } from './local';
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

export interface GenerateGroundedBriefInput {
  sourceId: string;
  docIndex: DocIndex;
  sections: readonly BriefPromptSection[];
  provider: LlmProvider;
  /** Source metadata; looked up from the repository when omitted. */
  source?: BriefPromptSource;
  model?: string;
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
 * `contentHash = sha256(normText + "\0" + sectionRanges.join(","))`, so a
 * re-extraction or a different section set invalidates the cached brief.
 */
export async function briefContentHash(
  normText: string,
  sections: readonly BriefPromptSection[],
): Promise<string> {
  const ranges = sections.map((section) => `${section.charStart}-${section.charEnd}`).join(',');
  return sha256Hex(`${normText}${SEGMENT_SEPARATOR}${ranges}`);
}

/* ------------------------------------------------------------ monthly budget */

/**
 * The current UTC month's stored brief usage. Fetched once per session because
 * the budget must not issue a database read before every click; a failed read is
 * not cached, so a Retry reaches the command again.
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

/**
 * Top-level, non-reference sections as prompt sections. Nested subsections are
 * already covered by their parent's range, and a references list is never
 * worth a claim, so both are skipped.
 */
export function buildPromptSections(
  docText: string,
  sections: readonly SectionNode[],
): BriefPromptSection[] {
  return sections
    .filter(
      (section) =>
        section.parent === null &&
        section.kind !== 'references' &&
        section.charEnd > section.charStart,
    )
    .map((section) => ({
      id: section.id,
      charStart: section.charStart,
      charEnd: section.charEnd,
      text: docText.slice(section.charStart, section.charEnd),
    }));
}

function resolveSource(
  sourceId: string,
  repo: BriefRepository,
  explicit: BriefPromptSource | undefined,
): BriefPromptSource {
  if (explicit !== undefined) return explicit;
  const record = repo.getSource(sourceId);
  if (record === undefined) return { title: sourceId };
  const source: BriefPromptSource = { title: record.title, authors: record.authors };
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
  const source = resolveSource(input.sourceId, repo, input.source);
  const promptVersion = promptVersionForProfile(input.provider.promptProfile);
  const model = input.model ?? input.provider.id;
  const createdAt = input.now === undefined ? new Date().toISOString() : input.now();

  input.onPhase?.('prompt');
  const contentHash = await briefContentHash(input.docIndex.norm, input.sections);
  const identity: BriefCacheIdentity = { contentHash, promptVersion, model };

  if (options.useCache) {
    const cached = await store.load(input.sourceId, identity);
    if (cached !== null) {
      return makeReady(cached, identity, true, null);
    }
  }

  input.onPhase?.('model');
  let generation;
  try {
    generation =
      input.provider.promptProfile === 'local'
        ? await generateLocalBrief(input.provider, {
            source,
            sections: input.sections,
            model,
            ...(input.signal === undefined ? {} : { signal: input.signal }),
          })
        : await generateBrief(input.provider, {
            source,
            sections: input.sections,
            model,
            ...(input.signal === undefined ? {} : { signal: input.signal }),
          });
  } catch (error) {
    return {
      status: 'failed',
      ...identity,
      error: failureCode(error),
      usage: emptyUsage(),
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
  const anchors = anchorBrief(input.docIndex, generation.value.brief);
  const coverage = computeCoverage(generation.value.brief, anchors);

  const stored = await persistBrief(store, {
    id: '',
    sourceId: input.sourceId,
    contentHash,
    promptVersion,
    model,
    brief: generation.value.brief,
    anchors,
    coverage,
    usage: generation.value.usage,
    attempts: generation.value.attempts,
    createdAt,
  });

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
  const source = resolveSource(input.sourceId, repo, input.source);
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
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
  } catch (error) {
    return {
      status: 'failed',
      ...identity,
      error: failureCode(error),
      usage: input.existing.usage,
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

  const mergedBrief = mergeSection(input.existing.brief, section);
  const mergedAnchors = [
    ...input.existing.anchors.filter((anchor) => anchor.sectionId !== section.sectionId),
    ...sectionAnchors,
  ];
  const coverage = computeCoverage(mergedBrief, mergedAnchors);
  const usage = addUsage(input.existing.usage, generation.value.usage);

  const stored = await persistBrief(store, {
    id: '',
    sourceId: input.sourceId,
    ...identity,
    brief: mergedBrief,
    anchors: mergedAnchors,
    coverage,
    usage,
    attempts: input.existing.attempts + generation.value.attempts,
    createdAt: input.existing.createdAt,
  });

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
