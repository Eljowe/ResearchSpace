/**
 * Brief prompt assembly. The current prompt text lives in `prompts/brief.v3.md`;
 * this module only interpolates the delimited variables documented there.
 *
 * Section character ranges are passed through as context for the model and are
 * never trusted on return; the validator checks ids, not ranges.
 */

import briefV3Raw from '../../../prompts/brief.v3.md?raw';

export const PROMPT_VERSION = 'brief@3';

/** Per-section character budget (~3k tokens). Longer sections are truncated. */
export const SECTION_CHAR_BUDGET = 12_000;

export const TRUNCATION_MARKER = '\n[truncated]\n';

export interface BriefPromptSource {
  title: string;
  authors?: readonly string[];
  year?: number | string;
}

export interface BriefPromptSection {
  /** Section id from the detected section tree, e.g. `s1`. */
  id: string;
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
   * Per-section character cap. Defaults to `SECTION_CHAR_BUDGET`; a provider
   * with a small context window (a local model) passes its own smaller value.
   */
  sectionCharBudget?: number;
}

export interface BriefPromptBuild {
  prompt: string;
  promptVersion: string;
  /** Ids of sections that were cut in the middle, in input order. */
  truncatedSectionIds: string[];
}

interface TruncatedText {
  text: string;
  truncated: boolean;
}

function truncateMiddle(text: string, charBudget: number): TruncatedText {
  if (text.length <= charBudget) return { text, truncated: false };

  // The marker counts against the budget so an overlong section never expands
  // the prompt beyond the per-section cap.
  const keep = charBudget - TRUNCATION_MARKER.length;
  const head = Math.ceil(keep / 2);
  const tail = keep - head;
  return {
    text: `${text.slice(0, head)}${TRUNCATION_MARKER}${text.slice(text.length - tail)}`,
    truncated: true,
  };
}

function formatAuthors(authors: readonly string[] | undefined): string {
  if (authors === undefined) return 'Unknown';
  const names = authors.map((author) => author.trim()).filter((author) => author.length > 0);
  return names.length > 0 ? names.join(', ') : 'Unknown';
}

function formatYear(year: number | string | undefined): string {
  if (year === undefined) return 'Unknown';
  const text = String(year).trim();
  return text.length > 0 ? text : 'Unknown';
}

function formatTitle(title: string): string {
  const text = title.trim();
  return text.length > 0 ? text : 'Untitled';
}

/** Literal replacement only: placeholder values are never re-interpreted. */
function fillTemplate(template: string, values: ReadonlyMap<string, string>): string {
  let output = template;
  for (const [key, value] of values) {
    output = output.replaceAll(`{{${key}}}`, value);
  }
  return output;
}

function budgetNote(charBudget: number): string {
  return (
    `Each section is capped at ${charBudget} characters (roughly ` +
    `${Math.round(charBudget / 4)} tokens). A longer section is cut in ` +
    'the middle, marked with [truncated], and only the visible text is available ' +
    'for quoting.'
  );
}

function renderSections(sections: readonly BriefPromptSection[], charBudget: number): string {
  if (sections.length === 0) return '(no sections were supplied)';

  return sections
    .map((section) => {
      const body = truncateMiddle(section.text, charBudget);
      return `## id: ${section.id}\n${section.charStart}-${section.charEnd}\n${body.text}`;
    })
    .join('\n\n');
}

/**
 * Build the user turn for a brief request. The returned `promptVersion` is
 * stored on the brief row and in the cache key.
 *
 * Rendering is defined by the prompt file's interpolation contract; section
 * text is inserted last so a quote can never trigger another placeholder.
 */
export function buildBriefPrompt(input: BuildBriefPromptInput): BriefPromptBuild {
  const charBudget = input.sectionCharBudget ?? SECTION_CHAR_BUDGET;
  const truncatedSectionIds = input.sections
    .filter((section) => section.text.length > charBudget)
    .map((section) => section.id);

  const values = new Map<string, string>([
    ['TITLE', formatTitle(input.source.title)],
    ['AUTHORS', formatAuthors(input.source.authors)],
    ['YEAR', formatYear(input.source.year)],
    ['BUDGET_NOTE', budgetNote(charBudget)],
    ['SECTIONS', renderSections(input.sections, charBudget)],
  ]);

  return {
    prompt: fillTemplate(briefV3Raw, values),
    promptVersion: PROMPT_VERSION,
    truncatedSectionIds,
  };
}
