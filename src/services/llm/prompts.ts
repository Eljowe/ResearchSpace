/**
 * Brief prompt assembly. The hosted prompt text lives in `prompts/brief.v6.md`;
 * the local sentence-citation profile lives in `prompts/brief.local.v3.md` and
 * its paper-level synthesis turn in `prompts/brief.local.synthesis.v2.md`.
 * This module only interpolates the delimited variables documented there.
 *
 * Each section header carries the detected role (see `SectionRole`); long mode
 * renders it as its own `Role:` line. Roles and character ranges are passed
 * through as context for the model and are never trusted on return; the
 * validator checks ids, not ranges or roles.
 */

import briefLocalSynthesisV2Raw from '../../../prompts/brief.local.synthesis.v2.md?raw';
import briefLocalV3Raw from '../../../prompts/brief.local.v3.md?raw';
import briefLongV2Raw from '../../../prompts/brief.long.v2.md?raw';
import briefV6Raw from '../../../prompts/brief.v6.md?raw';
import type { LocalSentenceIndex } from '../../lib/brief/citations';
import type { BriefSection } from '../../lib/brief/schema';
import type { TruncationEntry } from '../../lib/brief/truncation';
import type { SectionKind, SectionRole } from '../../lib/text/sections';
import { splitSentences } from '../../lib/text/sentences';

export const PROMPT_VERSION = 'brief@6';

/** Version of the local profile that asks for sentence numbers instead of quotes. */
export const LOCAL_PROMPT_VERSION = 'brief-local@3';

/**
 * Version of the per-section ("long document") profile. Its own version string
 * keeps the cache key separate from `brief@6` and `brief-local@3`.
 */
export const LONG_PROMPT_VERSION = 'brief-long@2';

/**
 * Every prompt version this build writes. A stored brief under another version
 * predates the current prompts and is shown as outdated, never silently mixed
 * with a regenerated section.
 */
export const CURRENT_PROMPT_VERSIONS: readonly string[] = [
  PROMPT_VERSION,
  LOCAL_PROMPT_VERSION,
  LONG_PROMPT_VERSION,
];

/** Output budget for one section answer; a section brief is small. */
export const LONG_SECTION_MAX_OUTPUT_TOKENS = 2_000;

/**
 * Output budget for the local paper-level synthesis (tldr, overview, tags).
 * Larger than the old tldr-only call because it now carries the overview.
 */
export const LOCAL_SYNTHESIS_MAX_OUTPUT_TOKENS = 400;

/** Standard prompts for quote text; local numbers sentences the app copies. */
export type BriefPromptProfile = 'standard' | 'local';

/** Per-section character budget (~3k tokens). Longer sections are truncated. */
export const SECTION_CHAR_BUDGET = 12_000;

/** Longest abstract the standard prompt shows, before its `[truncated]` marker. */
export const ABSTRACT_MAX_CHARS = 2_000;

/** Marker appended to an abstract that had to be cut, kept on one line. */
export const ABSTRACT_TRUNCATION_MARKER = ' [truncated]';

export const TRUNCATION_MARKER = '\n[truncated]\n';

export interface BriefPromptSource {
  title: string;
  authors?: readonly string[];
  year?: number | string;
  /**
   * Stored abstract or detected abstract-section text; rendered by the
   * standard profile and by the local synthesis turn (not by the local
   * per-section prompt). `null` and an empty string both render as `Unknown`.
   */
  abstract?: string | null;
}

export interface BriefPromptSection {
  /** Section id from the detected section tree, e.g. `s1`. */
  id: string;
  /**
   * Detected heading kind from the section tree. Never rendered; the brief
   * pipeline uses an `abstract` section as the prompt abstract when the source
   * stores none. Undefined for a hand-built section.
   */
  kind?: SectionKind;
  /**
   * Detected section role. Never rendered; the pipelines drop back matter
   * before prompting. Undefined for a hand-built section.
   */
  role?: SectionRole;
  /** Original `docText` offsets, end-exclusive. */
  charStart: number;
  charEnd: number;
  /** Text shown to the model for this section. */
  text: string;
}

export interface BuildBriefPromptInput {
  source: BriefPromptSource;
  sections: readonly BriefPromptSection[];
  /**
   * Uniform per-section character cap. Defaults to `SECTION_CHAR_BUDGET`; a
   * provider with a small context window (a local model) passes its own smaller
   * value.
   */
  sectionCharBudget?: number;
  /**
   * Per-section caps from `allocateSectionChars`, keyed by section id. When a
   * section has no entry the uniform cap applies. Used when the total budget has
   * to be shared instead of capping every section at the same number.
   */
  sectionCharBudgets?: ReadonlyMap<string, number>;
  /** Prompt shape to build; defaults to `standard`, which quotes verbatim. */
  profile?: BriefPromptProfile;
}

/**
 * Numbered sentences for one local-profile section. The citation resolver
 * consumes the same entries the prompt rendered, so a number can never drift
 * from the sentence it names.
 */
export interface LocalSectionIndexEntry extends LocalSentenceIndex {
  /**
   * Detected section role, rendered in the prompt header so the model can
   * judge what a sentence does. `body` when the caller supplied none.
   */
  role: SectionRole;
  /** Original `docText` offsets, end-exclusive. */
  charStart: number;
  charEnd: number;
  /** True when the section text was cut in the middle for this prompt. */
  truncated: boolean;
  /** Sentences before the `[truncated]` line; rendering only. */
  headSentenceCount: number;
}

export interface BriefPromptBuild {
  prompt: string;
  promptVersion: string;
  /**
   * Sections that were cut in the middle, in input order, with the characters
   * actually sent (marker excluded) and the section's full length.
   */
  truncation: TruncationEntry[];
  /** Local profile only: the numbered sentences the prompt rendered. */
  localIndex?: readonly LocalSectionIndexEntry[];
}

interface VisibleParts {
  head: string;
  tail: string;
  truncated: boolean;
}

/**
 * The head and tail a section keeps. The marker counts against the budget so
 * an overlong section never expands the prompt beyond the per-section cap; the
 * standard renderer and the local sentence index both split through here.
 */
function visibleParts(text: string, charBudget: number): VisibleParts {
  if (text.length <= charBudget) return { head: text, tail: '', truncated: false };

  const keep = charBudget - TRUNCATION_MARKER.length;
  const head = Math.ceil(keep / 2);
  const tail = keep - head;
  return {
    head: text.slice(0, head),
    tail: text.slice(text.length - tail),
    truncated: true,
  };
}

interface TruncatedText {
  text: string;
  truncated: boolean;
}

function truncateMiddle(text: string, charBudget: number): TruncatedText {
  const parts = visibleParts(text, charBudget);
  if (!parts.truncated) return { text, truncated: false };
  return { text: `${parts.head}${TRUNCATION_MARKER}${parts.tail}`, truncated: true };
}

interface LocalSectionSentences {
  sentences: string[];
  headSentenceCount: number;
  truncated: boolean;
}

/**
 * Split a section into the sentences the local prompt shows. A truncated
 * section is split either side of the marker and the marker is dropped; the
 * head sentences are numbered first, then the tail.
 */
function localSectionSentences(text: string, charBudget: number): LocalSectionSentences {
  const parts = visibleParts(text, charBudget);
  const headSentences = splitSentences(parts.head);
  const tailSentences = parts.truncated ? splitSentences(parts.tail) : [];
  return {
    sentences: [...headSentences, ...tailSentences],
    headSentenceCount: headSentences.length,
    truncated: parts.truncated,
  };
}

/**
 * The role text a section header shows. A hand-built section without a
 * detected role renders as `body`, the role the detector uses for a heading
 * that names none.
 */
function sectionRoleLabel(role: SectionRole | undefined): SectionRole {
  return role ?? 'body';
}

/**
 * The numbered sentences of every section, in the order the local prompt shows
 * them. The same entries drive the renderer and the citation resolver.
 */
export function buildLocalSectionIndex(
  sections: readonly BriefPromptSection[],
  sectionCharBudget: number = SECTION_CHAR_BUDGET,
  sectionCharBudgets?: ReadonlyMap<string, number>,
): LocalSectionIndexEntry[] {
  return sections.map((section) => {
    const budget = sectionCharBudgets?.get(section.id) ?? sectionCharBudget;
    const local = localSectionSentences(section.text, budget);
    return {
      sectionId: section.id,
      role: sectionRoleLabel(section.role),
      charStart: section.charStart,
      charEnd: section.charEnd,
      sentences: local.sentences,
      truncated: local.truncated,
      headSentenceCount: local.headSentenceCount,
    };
  });
}

/**
 * The `AUTHORS` value the prompt renders. Exported so the brief's paper-details
 * fingerprint hashes exactly the text the model saw.
 */
export function formatAuthors(authors: readonly string[] | undefined): string {
  if (authors === undefined) return 'Unknown';
  const names = authors.map((author) => author.trim()).filter((author) => author.length > 0);
  return names.length > 0 ? names.join(', ') : 'Unknown';
}

/** The `YEAR` value the prompt renders; exported for the fingerprint. */
export function formatYear(year: number | string | undefined): string {
  if (year === undefined) return 'Unknown';
  const text = String(year).trim();
  return text.length > 0 ? text : 'Unknown';
}

/** The `TITLE` value the prompt renders; exported for the fingerprint. */
export function formatTitle(title: string): string {
  const text = title.trim();
  return text.length > 0 ? text : 'Untitled';
}

/**
 * The abstract on one line: whitespace collapsed, cut at `ABSTRACT_MAX_CHARS`
 * with a marker. It is model input only, so the marker is plain text and does
 * not carry the section `[truncated]` framing.
 */
function formatAbstract(abstract: string | null | undefined): string {
  const collapsed = (abstract ?? '').replace(/\s+/g, ' ').trim();
  if (collapsed.length === 0) return 'Unknown';
  if (collapsed.length <= ABSTRACT_MAX_CHARS) return collapsed;
  return `${collapsed.slice(0, ABSTRACT_MAX_CHARS).trimEnd()}${ABSTRACT_TRUNCATION_MARKER}`;
}

const PLACEHOLDER_PATTERN = /\{\{([A-Z0-9_]+)\}\}/g;

/**
 * One-pass literal substitution. A value is inserted as-is, so `$&`, `$$`,
 * `$'` and `` $` `` in paper text are data rather than String.replace
 * patterns, and a value that itself contains a placeholder is never expanded
 * again. Unknown placeholders are left untouched for the caller to see.
 */
function fillTemplate(template: string, values: ReadonlyMap<string, string>): string {
  return template.replace(PLACEHOLDER_PATTERN, (match: string, key: string) => {
    return values.get(key) ?? match;
  });
}

function budgetNote(charBudget: number): string {
  return (
    `Each section is capped at ${charBudget} characters (roughly ` +
    `${Math.round(charBudget / 4)} tokens). A longer section is cut in ` +
    'the middle, marked with [truncated], and only the visible text is available ' +
    'for quoting.'
  );
}

/**
 * The note for a shared total budget, where no single cap describes the call.
 * It deliberately names no number: a per-section allocation varies.
 */
function sharedBudgetNote(): string {
  return (
    "Sections may be shortened to fit this model's context window. A shortened " +
    'section is cut in the middle, marked with [truncated], and only the visible ' +
    'text is available for quoting.'
  );
}

function renderSections(
  sections: readonly BriefPromptSection[],
  charBudget: number,
  sectionCharBudgets?: ReadonlyMap<string, number>,
): string {
  if (sections.length === 0) return '(no sections were supplied)';

  return sections
    .map((section) => {
      const budget = sectionCharBudgets?.get(section.id) ?? charBudget;
      const body = truncateMiddle(section.text, budget);
      const role = sectionRoleLabel(section.role);
      return `## id: ${section.id}\nrole: ${role}\n${section.charStart}-${section.charEnd}\n${body.text}`;
    })
    .join('\n\n');
}

/** One local section: id, role, range, then `[n] sentence` lines with the cut marked. */
function renderLocalSection(entry: LocalSectionIndexEntry): string {
  const lines = [
    `## id: ${entry.sectionId}`,
    `role: ${entry.role}`,
    `${entry.charStart}-${entry.charEnd}`,
  ];
  entry.sentences.forEach((sentence, position) => {
    if (entry.truncated && position === entry.headSentenceCount) lines.push('[truncated]');
    lines.push(`[${position + 1}] ${sentence}`);
  });
  if (entry.truncated && entry.headSentenceCount >= entry.sentences.length) {
    lines.push('[truncated]');
  }
  return lines.join('\n');
}

function renderLocalSections(index: readonly LocalSectionIndexEntry[]): string {
  if (index.length === 0) return '(no sections were supplied)';
  return index.map(renderLocalSection).join('\n\n');
}

/** The prompt version a profile is stored under; absent means the standard one. */
export function promptVersionForProfile(profile: BriefPromptProfile | undefined): string {
  return profile === 'local' ? LOCAL_PROMPT_VERSION : PROMPT_VERSION;
}

export interface BuildLocalSynthesisPromptInput {
  source: BriefPromptSource;
  /**
   * The kept sections, in input order. Only ids and summaries are rendered; a
   * local brief owns the claims, so the synthesis never sees section text.
   */
  sections: readonly BriefSection[];
}

/**
 * One block per kept section: its id, then its summary. Bounded by the
 * summaries the caller already validated, so no extra truncation applies.
 */
function renderSectionSummaries(sections: readonly BriefSection[]): string {
  if (sections.length === 0) return '(no section summaries were supplied)';
  return sections.map((section) => `## id: ${section.sectionId}\n${section.summary}`).join('\n\n');
}

/**
 * The user turn for the local paper-level synthesis: title, authors, year,
 * abstract and the kept summaries. `SECTIONS` is replaced last, so a summary
 * can never trigger another placeholder.
 *
 * The synthesis file is the paper-level turn of the same `brief-local@N`
 * profile: a change to either the section prompt or the synthesis prompt bumps
 * `LOCAL_PROMPT_VERSION`, so the cache key moves for both. The synthesis file
 * itself has not changed since `brief-local@2`; the section prompt's role
 * header is what took the profile to `brief-local@3`.
 */
export function buildLocalSynthesisPrompt(input: BuildLocalSynthesisPromptInput): string {
  const values = new Map<string, string>([
    ['TITLE', formatTitle(input.source.title)],
    ['AUTHORS', formatAuthors(input.source.authors)],
    ['YEAR', formatYear(input.source.year)],
    ['ABSTRACT', formatAbstract(input.source.abstract)],
    ['SECTIONS', renderSectionSummaries(input.sections)],
  ]);
  return fillTemplate(briefLocalSynthesisV2Raw, values);
}

export interface BuildLongSectionPromptInput {
  source: BriefPromptSource;
  section: BriefPromptSection;
  /** Display label for the heading; falls back to the section id. */
  sectionTitle?: string;
}

export interface LongSectionPromptBuild {
  prompt: string;
  promptVersion: string;
  /** The entry for this section when it exceeded `SECTION_CHAR_BUDGET`. */
  truncation: TruncationEntry[];
}

/**
 * Build the user turn for one section of a long-document brief. The section is
 * cut with `visibleParts`/`SECTION_CHAR_BUDGET`, exactly like the standard
 * builder, and the cut is recorded so the brief can say how much was sent.
 */
export function buildLongSectionPrompt(input: BuildLongSectionPromptInput): LongSectionPromptBuild {
  const parts = visibleParts(input.section.text, SECTION_CHAR_BUDGET);
  const body = parts.truncated
    ? `${parts.head}${TRUNCATION_MARKER}${parts.tail}`
    : input.section.text;
  const title = input.sectionTitle?.trim();

  const values = new Map<string, string>([
    ['TITLE', formatTitle(input.source.title)],
    ['AUTHORS', formatAuthors(input.source.authors)],
    ['YEAR', formatYear(input.source.year)],
    ['ABSTRACT', formatAbstract(input.source.abstract)],
    ['SECTION_ID', input.section.id],
    ['SECTION_TITLE', title !== undefined && title.length > 0 ? title : input.section.id],
    ['SECTION_ROLE', sectionRoleLabel(input.section.role)],
    ['CHAR_START', String(input.section.charStart)],
    ['CHAR_END', String(input.section.charEnd)],
    ['SECTION_TEXT', body],
  ]);

  return {
    prompt: fillTemplate(briefLongV2Raw, values),
    promptVersion: LONG_PROMPT_VERSION,
    truncation: parts.truncated
      ? [
          {
            sectionId: input.section.id,
            charsSent: parts.head.length + parts.tail.length,
            charsTotal: input.section.text.length,
          },
        ]
      : [],
  };
}

/**
 * Build the user turn for a brief request. The returned `promptVersion` is
 * stored on the brief row and in the cache key.
 *
 * Rendering is defined by the prompt file's interpolation contract; section
 * text is inserted last so a quote can never trigger another placeholder. The
 * local profile additionally returns the numbered sentence index it rendered.
 */
export function buildBriefPrompt(input: BuildBriefPromptInput): BriefPromptBuild {
  const profile = input.profile ?? 'standard';
  const charBudget = input.sectionCharBudget ?? SECTION_CHAR_BUDGET;
  const truncation: TruncationEntry[] = [];
  for (const section of input.sections) {
    const budget = input.sectionCharBudgets?.get(section.id) ?? charBudget;
    const parts = visibleParts(section.text, budget);
    if (!parts.truncated) continue;
    truncation.push({
      sectionId: section.id,
      charsSent: parts.head.length + parts.tail.length,
      charsTotal: section.text.length,
    });
  }

  const localIndex =
    profile === 'local'
      ? buildLocalSectionIndex(input.sections, charBudget, input.sectionCharBudgets)
      : undefined;
  const values = new Map<string, string>([
    ['TITLE', formatTitle(input.source.title)],
    ['AUTHORS', formatAuthors(input.source.authors)],
    ['YEAR', formatYear(input.source.year)],
    ['ABSTRACT', formatAbstract(input.source.abstract)],
    [
      'BUDGET_NOTE',
      input.sectionCharBudgets === undefined ? budgetNote(charBudget) : sharedBudgetNote(),
    ],
    [
      'SECTIONS',
      localIndex === undefined
        ? renderSections(input.sections, charBudget, input.sectionCharBudgets)
        : renderLocalSections(localIndex),
    ],
  ]);

  const build: BriefPromptBuild = {
    prompt: fillTemplate(localIndex === undefined ? briefV6Raw : briefLocalV3Raw, values),
    promptVersion: promptVersionForProfile(profile),
    truncation,
  };
  return localIndex === undefined ? build : { ...build, localIndex };
}
