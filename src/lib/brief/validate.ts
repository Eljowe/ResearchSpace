/**
 * Validation of an LLM brief candidate. Pure and total: it never throws, and
 * it reports every issue it can see so the retry turn can name them all.
 *
 * Error codes map to the app taxonomy:
 * - `E_BRIEF_SCHEMA` - shape problems (missing fields, wrong types, limits),
 * - `E_BRIEF_QUOTE`  - a quote broke the verbatim bounds or is absent,
 * - `E_BRIEF_SECTION` - a section id that was not supplied in the prompt.
 */

import { briefSchema, type Brief } from './schema';

export type Result<T, E> = { ok: true; value: T } | { ok: false; error: E };

export type BriefValidationCode = 'E_BRIEF_SCHEMA' | 'E_BRIEF_QUOTE' | 'E_BRIEF_SECTION';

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
}

interface RawIssue {
  readonly path: readonly PropertyKey[];
  readonly message: string;
  readonly params?: Record<string, unknown> | undefined;
}

const KNOWN_CODES: readonly BriefValidationCode[] = [
  'E_BRIEF_SCHEMA',
  'E_BRIEF_QUOTE',
  'E_BRIEF_SECTION',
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

function parseJson(text: string): Result<unknown, BriefValidationError[]> {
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
  const candidate = typeof raw === 'string' ? parseJson(raw) : { ok: true as const, value: raw };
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

  if (failures.length > 0) return { ok: false, error: failures };
  return { ok: true, value: parsed.data };
}
