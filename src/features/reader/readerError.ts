/**
 * Reader error surfaces (UX section 16).
 *
 * A failed command crosses the IPC boundary as `{ code, message }`. The UI
 * shows the actionable sentence chosen from the code, then the command's own
 * message as a secondary explanation, and keeps the code and any raw
 * `details` payload behind "Technical details" for support, so a command body
 * is never the first thing the user reads.
 *
 * Pure: no React, no services. `ReaderErrorNote` renders the shape; the reader
 * stores it where it used to store a bare string.
 */

import { ERROR_MESSAGES, errorLike } from '../../lib/errors';

export interface ReaderErrorView {
  /** Coded failure (`E_IO`, `E_LLM_AUTH`, ...); null for app-authored text. */
  code: string | null;
  /** One actionable sentence the user reads first. */
  summary: string;
  /** The command's own message, shown as a secondary paragraph; null when it
   * repeats the summary or there is none. */
  detail: string | null;
  /** An opaque `details` string from the command, only inside the disclosure. */
  technical: string | null;
}

const GENERIC_SUMMARY = 'Something went wrong. Try again; the local log holds the detail.';

/** The thrown value's own text, when it carries one. Never the mapped summary. */
function rawMessageOf(value: unknown): string | null {
  if (typeof value === 'string') {
    return value.trim().length === 0 ? null : value;
  }
  if (value instanceof Error) {
    return value.message.trim().length === 0 ? null : value.message;
  }
  if (typeof value !== 'object' || value === null || !('message' in value)) return null;

  const { message } = value as { message?: unknown };
  return typeof message === 'string' && message.trim().length > 0 ? message : null;
}

/** A `details` string from the command, kept for the disclosure only. */
function technicalOf(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || !('details' in value)) return null;

  const { details } = value as { details?: unknown };
  return typeof details === 'string' && details.trim().length > 0 ? details : null;
}

/** A failed command: mapped sentence first, its message second, raw details folded. */
export function readerErrorView(value: unknown): ReaderErrorView {
  const { code } = errorLike(value);
  const summary = ERROR_MESSAGES[code] ?? GENERIC_SUMMARY;
  const detail = rawMessageOf(value);
  return {
    code,
    summary,
    detail: detail === summary ? null : detail,
    technical: technicalOf(value),
  };
}

/** An app-authored explanation with no code and no raw command message. */
export function readerNotice(summary: string): ReaderErrorView {
  return { code: null, summary, detail: null, technical: null };
}
