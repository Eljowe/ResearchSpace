/**
 * Validation of an LLM brief candidate. Pure and total: it never throws, and
 * it reports every issue it can see so the retry turn can name them all.
 *
 * Error codes map to the app taxonomy:
 * - `E_BRIEF_SCHEMA` - shape problems (missing fields, wrong types, limits),
 * - `E_BRIEF_QUOTE`  - a quote broke the verbatim bounds or is absent,
 * - `E_BRIEF_SECTION` - a section id that was not supplied in the prompt,
 * - `E_BRIEF_KIND` - a `result` whose quotes report no outcome,
 * - `E_BRIEF_NUMBER` - a stated metric or value whose digits are not quoted,
 * - `E_BRIEF_TAG` - a tag that is neither a study type nor a term from the
 *   grounding text.
 *
 * The three semantic codes need `groundingText`, which the hosted path and the
 * local per-section path both pass (see `ValidateBriefOptions`).
 */

import type { SectionRole } from '../text/sections';
import { briefSchema, STUDY_TYPES, type Brief, type BriefSection, type Claim } from './schema';

export type Result<T, E> = { ok: true; value: T } | { ok: false; error: E };

export type BriefValidationCode =
  | 'E_BRIEF_SCHEMA'
  | 'E_BRIEF_QUOTE'
  | 'E_BRIEF_SECTION'
  | 'E_BRIEF_KIND'
  | 'E_BRIEF_NUMBER'
  | 'E_BRIEF_TAG';

export interface BriefValidationError {
  code: BriefValidationCode;
  /** Dotted zod path, e.g. `sections.0.claims.0.quotes.0.text`. */
  path: string;
  message: string;
  /** One human line shown verbatim to the model on retry. */
  line: string;
}

export interface ValidateBriefOptions {
  /** Section ids rendered into the prompt; any other id is unknown. */
  sectionIds: readonly string[];
  /**
   * Title + abstract + section text, already concatenated, for the semantic
   * checks. The hosted pipeline and the local per-section runner (one section's
   * text, then the full text for the merge check) pass it, which turns on
   * `E_BRIEF_KIND`, `E_BRIEF_NUMBER` and `E_BRIEF_TAG`. Direct callers that
   * omit it get only shape, quote and section rules; they are answering a
   * prompt that never asked for an outcome marker, a copied metric, or grounded
   * tags, so the strict rules would reject a correct answer.
   */
  groundingText?: string;
  /**
   * Detected role per section id, from `src/lib/text/sections.ts`. A `result`
   * in an `introduction` or `method` section must name an explicit reported
   * outcome; elsewhere the wider marker (digits, percentages, comparisons)
   * still applies. Missing roles keep the pre-role rule, so old callers and
   * hand-built sections validate unchanged.
   */
  sectionRoles?: ReadonlyMap<string, SectionRole>;
}

/** The zod-issue shape the mapping needs; exported so other candidate schemas reuse it. */
export interface RawIssue {
  readonly path: readonly PropertyKey[];
  readonly message: string;
  readonly params?: Record<string, unknown> | undefined;
}

const KNOWN_CODES: readonly BriefValidationCode[] = [
  'E_BRIEF_SCHEMA',
  'E_BRIEF_QUOTE',
  'E_BRIEF_SECTION',
  'E_BRIEF_KIND',
  'E_BRIEF_NUMBER',
  'E_BRIEF_TAG',
];

function isBriefValidationCode(value: unknown): value is BriefValidationCode {
  return typeof value === 'string' && (KNOWN_CODES as readonly string[]).includes(value);
}

function formatLine(code: BriefValidationCode, path: string, message: string): string {
  return path.length > 0 ? `${code} ${path}: ${message}` : `${code}: ${message}`;
}

function makeError(
  code: BriefValidationCode,
  path: readonly PropertyKey[],
  message: string,
): BriefValidationError {
  const dotted = path.map(String).join('.');
  return { code, path: dotted, message, line: formatLine(code, dotted, message) };
}

function codeForIssue(issue: RawIssue): BriefValidationCode {
  const declared = issue.params?.['briefCode'];
  if (isBriefValidationCode(declared)) return declared;
  const path = issue.path.map(String).join('.');
  if (/(^|\.)quotes(\.|$)/.test(path)) return 'E_BRIEF_QUOTE';
  return 'E_BRIEF_SCHEMA';
}

function toValidationError(issue: RawIssue): BriefValidationError {
  return makeError(codeForIssue(issue), issue.path, issue.message);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown parse error';
}

/**
 * Wording that makes a quoted sentence a reported outcome. It accepts at least
 * every trigger `classifyMockKind` uses, so a deterministic document-mode
 * brief never fails the v4 kind rule: digits, a percentage, a comparison, an
 * explicit "we find/show/observe/report/measured", or a results sentence that
 * reports its finding. The Finnish markers mirror the English ones ("prosenttia",
 * "verrattuna", "korkeampi kuin").
 *
 * `\b` treats only ASCII word characters as word characters, so it fails after
 * `ä`/`ö`; every alternative that can end in a Finnish letter uses a Unicode
 * lookaround instead.
 */
const WORD_START = '(?<![\\p{L}\\p{N}])';
const WORD_END = '(?![\\p{L}\\p{N}])';

/** An explicit first-person or results-reporting outcome phrase, English or Finnish. */
const EXPLICIT_OUTCOME_SOURCE = [
  `${WORD_START}we (?:find|found|show|showed|observe|observed|report|reported|measure|measured|demonstrate|demonstrated)${WORD_END}`,
  `${WORD_START}(?:results?|ablations?|experiments?|evaluations?|analyses?|findings?) (?:show|showed|indicate|indicated|find|found|reveal|revealed)${WORD_END}`,
  `${WORD_START}found that${WORD_END}`,
  `${WORD_START}(?:havaitsimme|havaittiin|havaitaan|osoittavat|osoittaa|osoitti|raportoimme|mittasimme|totesimme|todettiin)${WORD_END}`,
  `${WORD_START}tulokset osoittavat${WORD_END}`,
  `${WORD_START}tutkimus osoitti${WORD_END}`,
].join('|');

/**
 * The wider outcome marker: an explicit phrase, a number, a percentage, a
 * comparison, or a Finnish comparison word. A digit alone is enough here, but
 * not in an `introduction` or `method` section (see `claimSemanticIssues`).
 */
const OUTCOME_MARKER = new RegExp(
  [
    EXPLICIT_OUTCOME_SOURCE,
    '\\d',
    'percent',
    'compared (?:with|to)',
    '(?:higher|lower|better|worse|more|fewer|less|greater) than',
    'outperform(?:s|ed)?',
    `${WORD_START}prosenttia${WORD_END}`,
    `${WORD_START}prosenttiyksikköä${WORD_END}`,
    `${WORD_START}verrattuna${WORD_END}`,
    `${WORD_START}(?:korkeampi|matalampi|parempi|huonompi)${WORD_END}`,
  ].join('|'),
  'iu',
);

const EXPLICIT_OUTCOME_MARKER = new RegExp(EXPLICIT_OUTCOME_SOURCE, 'iu');

/** Roles where a digit, list index or attachment label cannot make a result. */
const STRICT_RESULT_ROLES: ReadonlySet<SectionRole> = new Set<SectionRole>([
  'introduction',
  'method',
]);

/** Numbers in a text, with `,` tolerated as the decimal mark (v4 rule). */
const NUMBER_TOKEN = /\d+(?:[.,]\d+)?/g;

function numberTokens(text: string): string[] {
  return [...text.matchAll(NUMBER_TOKEN)].map((match) => match[0].replace(',', '.'));
}

/** The numbers a claim states in `metric` and `value`, in first-seen order. */
function suppliedNumbers(claim: Claim): string[] {
  const numbers: string[] = [];
  for (const field of [claim.metric, claim.value]) {
    if (field === undefined) continue;
    for (const token of numberTokens(field)) {
      if (!numbers.includes(token)) numbers.push(token);
    }
  }
  return numbers;
}

/** The numbers quoted by any of the claim's quotes. */
function quotedNumbers(claim: Claim): Set<string> {
  const numbers = new Set<string>();
  for (const quote of claim.quotes) {
    for (const token of numberTokens(quote.text)) numbers.add(token);
  }
  return numbers;
}

function normaliseTag(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

const STUDY_TYPE_TAGS: ReadonlySet<string> = new Set(STUDY_TYPES);

/**
 * Whether a tag is a study type or occurs in the grounding text. Exported so
 * the salvage pass can drop an ungrounded tag without re-implementing the rule.
 */
export function tagIsGrounded(tag: string, groundingText: string): boolean {
  return (
    STUDY_TYPE_TAGS.has(normaliseTag(tag)) ||
    normaliseTag(groundingText).includes(normaliseTag(tag))
  );
}

/**
 * The v4 rules for one claim: a result must report an outcome, and a stated
 * metric or value must be quoted. `base` is the claim's path. In an
 * `introduction` or `method` section the only accepted outcome is an explicit
 * reported-outcome phrase, so a digit, list index or attachment label cannot
 * turn a statement into a result.
 */
function claimSemanticIssues(
  claim: Claim,
  base: readonly PropertyKey[],
  role: SectionRole | undefined,
): BriefValidationError[] {
  const issues: BriefValidationError[] = [];

  if (claim.kind === 'result') {
    const strict = role !== undefined && STRICT_RESULT_ROLES.has(role);
    const marker = strict ? EXPLICIT_OUTCOME_MARKER : OUTCOME_MARKER;
    if (!claim.quotes.some((quote) => marker.test(quote.text))) {
      issues.push(
        makeError(
          'E_BRIEF_KIND',
          [...base, 'kind'],
          strict
            ? `a result in a${role === 'introduction' ? 'n' : ''} ${role} section must ` +
                'explicitly report this work\'s own outcome (for example "we find", ' +
                '"we show", "we observe", "we report"); a digit alone is not enough. ' +
                'Re-tag it as "claim" or quote the sentence that reports the outcome'
            : 'a result must report an outcome (a number, a percentage, a comparison, or ' +
                '"we find/show/observe/report"); re-tag it as "claim" or quote the sentence ' +
                'that reports the outcome',
        ),
      );
    }
  }

  const stated = suppliedNumbers(claim);
  if (stated.length > 0) {
    const quoted = quotedNumbers(claim);
    if (stated.some((number) => !quoted.has(number))) {
      issues.push(
        makeError(
          'E_BRIEF_NUMBER',
          [...base, claim.value === undefined ? 'metric' : 'value'],
          "the stated metric or value must appear in one of the claim's quotes; quote " +
            'the sentence that reports that number, or remove the field',
        ),
      );
    }
  }

  return issues;
}

/**
 * The v4 claim rules for one section, with paths relative to the section.
 * The per-section (`brief-long@1`) validator calls this after its own shape
 * pass so the kind and number rules live in one place.
 */
export function sectionSemanticIssues(
  section: BriefSection,
  groundingText: string | undefined,
  sectionRole?: SectionRole | undefined,
): BriefValidationError[] {
  if (groundingText === undefined) return [];
  return section.claims.flatMap((claim, index) =>
    claimSemanticIssues(claim, ['claims', index], sectionRole),
  );
}

/**
 * The v4 semantic rules: a result must report an outcome, a stated metric or
 * value must be quoted, and a tag must be a study type or a term copied from
 * the grounding text. Returns every issue; an empty list means the brief is
 * semantically sound (shape rules are checked separately).
 */
function semanticIssues(
  brief: Brief,
  groundingText: string | undefined,
  sectionRoles: ReadonlyMap<string, SectionRole> | undefined,
): BriefValidationError[] {
  if (groundingText === undefined) return [];

  const issues: BriefValidationError[] = [];
  brief.sections.forEach((section, sectionIndex) => {
    const role = sectionRoles?.get(section.sectionId);
    section.claims.forEach((claim, claimIndex) => {
      issues.push(
        ...claimSemanticIssues(claim, ['sections', sectionIndex, 'claims', claimIndex], role),
      );
    });
  });

  if (brief.tags !== undefined) {
    brief.tags.forEach((tag, index) => {
      if (tagIsGrounded(tag, groundingText)) return;
      issues.push(
        makeError(
          'E_BRIEF_TAG',
          ['tags', index],
          `tag "${tag}" is not a study type and does not appear in the title, abstract, ` +
            'or section text; use a study type or copy the term verbatim',
        ),
      );
    });
  }

  return issues;
}

/**
 * A markdown fence line is ``` alone or ```` ```json ```` (any case). Providers
 * wrap JSON in one despite the prompt, so it is stripped before parsing; no
 * other repair is attempted.
 */
const FENCE_LINE = /^```[ \t]*(?:json)?[ \t]*$/i;

/**
 * The candidate text without one surrounding markdown code fence. Trims first,
 * then drops the opening ``` line and a closing ``` when both are present; an
 * opening fence without a closing one still gets its body parsed, and text
 * that does not start with a fence is returned trimmed and untouched.
 */
function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith('```')) return trimmed;

  const firstBreak = trimmed.search(/\r?\n/);
  if (firstBreak === -1) return trimmed;
  if (!FENCE_LINE.test(trimmed.slice(0, firstBreak).trim())) return trimmed;

  let body = trimmed.slice(firstBreak).trimStart();
  const withoutTrailing = body.trimEnd();
  if (withoutTrailing.endsWith('```')) {
    body = withoutTrailing.slice(0, -3);
  }
  return body.trim();
}

export function parseJsonCandidate(text: string): Result<unknown, BriefValidationError[]> {
  try {
    const value: unknown = JSON.parse(stripCodeFence(text));
    return { ok: true, value };
  } catch (error) {
    return {
      ok: false,
      error: [
        makeError('E_BRIEF_SCHEMA', [], `response is not valid JSON (${errorMessage(error)})`),
      ],
    };
  }
}

/** Map zod issues to the app's validation errors; shared by the long-section schema. */
export function validationErrorsFromIssues(issues: readonly RawIssue[]): BriefValidationError[] {
  return issues.map(toValidationError);
}

/**
 * The diagnostic lines the brief pane shows and copies: `path: message` for the
 * first `limit` issues. They name rules and counts, never the claim or quote
 * text that broke them.
 */
export function briefIssueLines(issues: readonly BriefValidationError[], limit = 3): string[] {
  return issues
    .slice(0, Math.max(0, limit))
    .map((issue) => (issue.path.length > 0 ? `${issue.path}: ${issue.message}` : issue.message));
}

/**
 * Parse and validate a candidate brief. `raw` may be the model's raw string
 * (parsed as JSON here) or an already parsed value. All issues are collected;
 * the caller decides whether to retry.
 */
export function validateBriefCandidate(
  raw: unknown,
  options: ValidateBriefOptions,
): Result<Brief, BriefValidationError[]> {
  const candidate =
    typeof raw === 'string' ? parseJsonCandidate(raw) : { ok: true as const, value: raw };
  if (!candidate.ok) return candidate;

  const parsed = briefSchema.safeParse(candidate.value);
  if (!parsed.success) {
    return { ok: false, error: parsed.error.issues.map(toValidationError) };
  }

  const known = new Set(options.sectionIds);
  const failures: BriefValidationError[] = [];
  parsed.data.sections.forEach((section, index) => {
    if (!known.has(section.sectionId)) {
      const available = options.sectionIds.length > 0 ? options.sectionIds.join(', ') : 'none';
      failures.push(
        makeError(
          'E_BRIEF_SECTION',
          ['sections', index, 'sectionId'],
          `unknown section id "${section.sectionId}"; use one of: ${available}`,
        ),
      );
    }
  });

  // Reported together with the section issues so one retry can fix everything.
  failures.push(...semanticIssues(parsed.data, options.groundingText, options.sectionRoles));

  if (failures.length > 0) return { ok: false, error: failures };
  return { ok: true, value: parsed.data };
}
