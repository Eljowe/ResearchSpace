/**
 * Multi-file import queue model (TASKS M1-08).
 *
 * Pure functions only. The dialog renders what `planQueue` and `reduceQueue`
 * return; `src/services/importQueue.ts` runs the jobs one at a time and feeds
 * events back through the same reducer. That split keeps the queue rules
 * testable without React, IPC, or a filesystem.
 *
 * Cancel semantics are the reason the reducer owns the state: cancelling drops
 * every job that has not started, while the one in-flight job keeps its
 * `working` status and is allowed to finish. Because the import command is
 * transactional, a finished in-flight job is a complete source row, and nothing
 * behind it ever started, so no partial row can exist.
 */

import { ABSOLUTE_PATH_PATTERN } from '../../services/contracts';

/** Where one job stands. `linked` is reserved for second-file linking. */
export type ImportJobStatus = 'queued' | 'working' | 'imported' | 'duplicate' | 'linked' | 'failed';

/**
 * Why a successful import still needs a warning chip. `scanned` is the M6-01
 * low-text verdict: the PDF has too little text for search, anchors, or briefs,
 * and v1 does not OCR. `large` is the M6-12 page-count advisory for a document
 * above 800 pages, which extracts but takes longer.
 */
export type ImportWarning = 'scanned' | 'large';

/** The chip text for a warned job; shared by the dialog and its tests. */
export const WARNED_LABEL = 'likely scanned - no text layer';

/** The chip text for an 801-1,000 page document. */
export const LARGE_WARNING_LABEL = 'large document - over 800 pages, extraction may take longer';

/** One row in the import queue. */
export interface ImportJob {
  /** Deterministic within one plan: index plus a hash of the value. */
  id: string;
  /** Display name: the file name, URL path segment, or a supplied label. */
  name: string;
  bytes?: number;
  /** Absolute path for a local file, or the https URL for a URL job. */
  pathOrUrl: string;
  status: ImportJobStatus;
  /** Set once the job resolved to a library row. */
  sourceId?: string;
  /** The `CommandError` code of a failure, for the row's message and Retry. */
  errorCode?: string;
  /** Set when the import succeeded but deserves the warning chip. */
  warning?: ImportWarning;
  /**
   * The project chosen when this job was queued. Captured on the job instead of
   * being read from the picker when work finishes, so changing "Import into"
   * while earlier rows are queued cannot file them into the wrong project.
   */
  targetProjectId?: string;
}

/** One thing to queue: a path and/or a label and size. */
export interface QueueInput {
  pathOrUrl: string;
  name?: string;
  bytes?: number;
  /** The project to file this job into once it imports; omit for no project. */
  targetProjectId?: string | null;
}

/** A transition the runner reports back. */
export type QueueEvent =
  | { type: 'start'; jobId: string }
  | { type: 'imported'; jobId: string; sourceId: string }
  | { type: 'duplicate'; jobId: string; sourceId: string }
  | { type: 'linked'; jobId: string; sourceId: string }
  | { type: 'warned'; jobId: string; reason: ImportWarning }
  | { type: 'failed'; jobId: string; errorCode: string }
  | { type: 'retry'; jobId: string }
  | { type: 'cancel' };

/** Counts for the queue header. */
export interface QueueSummary {
  total: number;
  queued: number;
  working: number;
  imported: number;
  duplicate: number;
  linked: number;
  failed: number;
  /** Rows that reached a final state, including failures. */
  finished: number;
}

const HASH_OFFSET = 0x811c9dc5;
const HASH_PRIME = 0x01000193;

/** 32-bit FNV-1a rendered as eight hex characters; stable across sessions. */
function fnv1a(value: string): string {
  let hash = HASH_OFFSET;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, HASH_PRIME);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** True for an absolute `https://` URL, which the URL tab produces. */
export function isUrl(value: string): boolean {
  return /^https:\/\/[^\s]+/i.test(value.trim());
}

/**
 * The label shown in a queue row: the last path segment for a file or URL, or
 * the host when the path names nothing.
 */
export function displayName(pathOrUrl: string): string {
  const trimmed = pathOrUrl.trim();
  if (trimmed.length === 0) return 'Untitled';

  const withoutFragment = trimmed.split('#')[0] ?? trimmed;
  const withoutQuery = withoutFragment.split('?')[0] ?? withoutFragment;
  const withoutTrailing = withoutQuery.replace(/[\\/]+$/, '');
  const segments = withoutTrailing.split(/[\\/]/);
  const last = segments[segments.length - 1] ?? '';

  return last.length > 0 ? last : withoutTrailing;
}

/**
 * Turns inputs into queued jobs. Blank inputs are dropped; ids are
 * deterministic, so a re-plan of the same list compares equal.
 *
 * `startAt` is the first id index to use. The queue keeps a monotonic counter
 * so a later `add` cannot reuse `q0-…` from an earlier one, even after a cancel
 * removed rows: duplicate ids would collide as React keys and make an outcome
 * event apply to the wrong row.
 */
export function planQueue(inputs: readonly QueueInput[], startAt = 0): ImportJob[] {
  const jobs: ImportJob[] = [];

  for (const input of inputs) {
    const value = input.pathOrUrl.trim();
    if (value.length === 0) continue;

    const supplied = input.name?.trim();
    const job: ImportJob = {
      id: `q${startAt + jobs.length}-${fnv1a(value)}`,
      name: supplied !== undefined && supplied.length > 0 ? supplied : displayName(value),
      pathOrUrl: value,
      status: 'queued',
    };
    if (input.bytes !== undefined) {
      job.bytes = input.bytes;
    }
    if (input.targetProjectId !== undefined && input.targetProjectId !== null) {
      job.targetProjectId = input.targetProjectId;
    }
    jobs.push(job);
  }

  return jobs;
}

function baseOf(job: ImportJob, status: ImportJobStatus): ImportJob {
  const next: ImportJob = {
    id: job.id,
    name: job.name,
    pathOrUrl: job.pathOrUrl,
    status,
  };
  if (job.bytes !== undefined) {
    next.bytes = job.bytes;
  }
  if (job.targetProjectId !== undefined) {
    next.targetProjectId = job.targetProjectId;
  }
  return next;
}

function withSource(job: ImportJob, status: ImportJobStatus, sourceId: string): ImportJob {
  const next = baseOf(job, status);
  next.sourceId = sourceId;
  return next;
}

function withFailure(job: ImportJob, errorCode: string): ImportJob {
  const next = baseOf(job, 'failed');
  next.errorCode = errorCode;
  return next;
}

/**
 * Applies one event. Unknown or out-of-order events are ignored rather than
 * throwing, so a late result from a cancelled job cannot corrupt the list.
 *
 * - `start` only enters `working` when nothing else is working (max 1).
 * - `imported`/`duplicate`/`linked`/`failed` only apply to a `working` job.
 * - `warned` adds the warning chip to an `imported` job; a duplicate is not
 *   re-checked, and the reason is cleared by any later transition.
 * - `retry` moves a `failed` job back to `queued`, clearing the error.
 * - `cancel` drops every `queued` job and leaves completed and working rows.
 */
export function reduceQueue(jobs: readonly ImportJob[], event: QueueEvent): ImportJob[] {
  switch (event.type) {
    case 'start': {
      if (jobs.some((job) => job.status === 'working')) return [...jobs];
      const index = jobs.findIndex((job) => job.id === event.jobId && job.status === 'queued');
      if (index === -1) return [...jobs];
      return jobs.map((job, position) => (position === index ? baseOf(job, 'working') : job));
    }

    case 'imported':
    case 'duplicate':
    case 'linked': {
      const index = jobs.findIndex((job) => job.id === event.jobId && job.status === 'working');
      if (index === -1) return [...jobs];
      return jobs.map((job, position) =>
        position === index ? withSource(job, event.type, event.sourceId) : job,
      );
    }

    case 'failed': {
      const index = jobs.findIndex((job) => job.id === event.jobId && job.status === 'working');
      if (index === -1) return [...jobs];
      return jobs.map((job, position) =>
        position === index ? withFailure(job, event.errorCode) : job,
      );
    }

    case 'warned': {
      const index = jobs.findIndex((job) => job.id === event.jobId && job.status === 'imported');
      if (index === -1) return [...jobs];
      return jobs.map((job, position) =>
        position === index ? { ...job, warning: event.reason } : job,
      );
    }

    case 'retry': {
      const index = jobs.findIndex((job) => job.id === event.jobId && job.status === 'failed');
      if (index === -1) return [...jobs];
      return jobs.map((job, position) => (position === index ? baseOf(job, 'queued') : job));
    }

    case 'cancel':
      return jobs.filter((job) => job.status !== 'queued');
  }
}

/** The next job the runner may start, or undefined when nothing is queued. */
export function nextJob(jobs: readonly ImportJob[]): ImportJob | undefined {
  return jobs.find((job) => job.status === 'queued');
}

/** True while any row is queued or in flight, which is when Cancel matters. */
export function hasPending(jobs: readonly ImportJob[]): boolean {
  return jobs.some((job) => job.status === 'queued' || job.status === 'working');
}

/** True when the row has a Retry action. Every failure is retryable. */
export function canRetry(job: ImportJob): boolean {
  return job.status === 'failed';
}

/** Counts per status for the dialog header. */
export function queueSummary(jobs: readonly ImportJob[]): QueueSummary {
  const summary: QueueSummary = {
    total: jobs.length,
    queued: 0,
    working: 0,
    imported: 0,
    duplicate: 0,
    linked: 0,
    failed: 0,
    finished: 0,
  };

  for (const job of jobs) {
    switch (job.status) {
      case 'queued':
        summary.queued += 1;
        break;
      case 'working':
        summary.working += 1;
        break;
      case 'imported':
        summary.imported += 1;
        break;
      case 'duplicate':
        summary.duplicate += 1;
        break;
      case 'linked':
        summary.linked += 1;
        break;
      case 'failed':
        summary.failed += 1;
        break;
    }
    if (
      job.status === 'imported' ||
      job.status === 'duplicate' ||
      job.status === 'linked' ||
      job.status === 'failed'
    ) {
      summary.finished += 1;
    }
  }

  return summary;
}

/** "3 imported, 1 duplicate, 1 failed", skipping empty counts. */
export function summaryText(summary: QueueSummary): string {
  const parts: string[] = [];
  if (summary.imported > 0) parts.push(`${summary.imported} imported`);
  if (summary.linked > 0) parts.push(`${summary.linked} linked`);
  if (summary.duplicate > 0) {
    parts.push(`${summary.duplicate} ${summary.duplicate === 1 ? 'duplicate' : 'duplicates'}`);
  }
  if (summary.failed > 0) parts.push(`${summary.failed} failed`);
  if (summary.working > 0) parts.push(`${summary.working} importing`);
  if (summary.queued > 0) parts.push(`${summary.queued} queued`);
  return parts.join(', ');
}

/** One line for the queue header; empty when nothing has been added. */
export function queueSummaryText(jobs: readonly ImportJob[]): string {
  return summaryText(queueSummary(jobs));
}

/** Human label for an error code shown on a failed row. */
const FAILURE_LABELS: Readonly<Record<string, string>> = {
  E_VALIDATION: 'Needs attention',
  E_IO: 'Could not read the file',
  E_NOT_FOUND: 'File not found',
  E_INTERNAL: 'Import failed',
  E_METADATA_UPSTREAM: 'Remote request failed',
  E_PDF_CORRUPT: 'Not a readable PDF',
  E_PDF_NO_TEXT: 'No text layer',
  E_PDF_TOO_LARGE: 'Too many pages',
};

export function failureLabel(errorCode: string | undefined): string {
  if (errorCode === undefined) return 'Import failed';
  return FAILURE_LABELS[errorCode] ?? errorCode;
}

/**
 * The page notice when a paper imported but could not join the chosen project.
 * The import is kept; the notice names the next step rather than the error
 * message, which can carry a path or upstream text.
 */
export function projectFilingProblem(
  jobName: string,
  projectName: string,
  errorCode: string,
): string {
  return `${jobName} imported, but it could not be added to ${projectName} (${errorCode}). Add it to the project from the library.`;
}

/**
 * The project an import should file into. `'none'` is the form's explicit "No
 * project"; a blank value is the initial state and falls back to the active
 * project, which is also the form's default. The value is trimmed and is never
 * turned into an id that was not supplied.
 */
export function filingTargetId(activeProjectId: string | null, chosen: string): string | null {
  const value = chosen.trim();
  if (value === 'none') return null;
  if (value.length > 0) return value;

  const active = activeProjectId?.trim() ?? '';
  return active.length > 0 && active !== 'none' ? active : null;
}

/** The page notice after an import, naming the project when one received it. */
export function importFiledNotice(title: string, projectName: string | null): string {
  return projectName === null
    ? `Imported “${title}”.`
    : `Imported “${title}” into “${projectName}”.`;
}

/** True when a successful job carries the scanned-PDF warning chip. */
export function isWarned(job: ImportJob): boolean {
  return job.warning !== undefined;
}

/** The chip text for a warned job. */
const WARNING_LABELS: Readonly<Record<ImportWarning, string>> = {
  scanned: WARNED_LABEL,
  large: LARGE_WARNING_LABEL,
};

export function warningLabel(warning: ImportWarning): string {
  return WARNING_LABELS[warning];
}

const STATUS_LABELS: Readonly<Record<ImportJobStatus, string>> = {
  queued: 'Queued',
  working: 'Importing…',
  imported: 'Imported',
  duplicate: 'Duplicate',
  linked: 'Linked',
  failed: 'Failed',
};

export function statusLabel(status: ImportJobStatus): string {
  return STATUS_LABELS[status];
}

/**
 * Splits the desktop path field into valid absolute paths and lines to correct.
 * One path per line; blank lines are ignored.
 */
export function parsePathList(text: string): { paths: string[]; invalid: string[] } {
  const paths: string[] = [];
  const invalid: string[] = [];

  for (const line of text.split(/\r?\n/)) {
    const value = line.trim();
    if (value.length === 0) continue;
    if (ABSOLUTE_PATH_PATTERN.test(value) && !isUrl(value)) paths.push(value);
    else invalid.push(value);
  }

  return { paths, invalid };
}

/**
 * Splits the URL field into https URLs and values to correct. Any whitespace or
 * comma separates entries, so a pasted list works.
 */
export function parseUrlList(text: string): { urls: string[]; invalid: string[] } {
  const urls: string[] = [];
  const invalid: string[] = [];

  for (const token of text.split(/[\s,]+/)) {
    const value = token.trim();
    if (value.length === 0) continue;
    if (isUrl(value)) urls.push(value);
    else invalid.push(value);
  }

  return { urls, invalid };
}
