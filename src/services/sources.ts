/**
 * Metadata writes for one source.
 *
 * The desktop shell sends one `update_source_metadata` call; Rust validates the
 * CSL again, then updates `csl_json`, the derived columns, `metadata_incomplete`,
 * and (only for an untouched import placeholder) `cite_key` in one transaction.
 *
 * A plain browser has no SQLite, so the fallback derives the same columns from
 * the same `src/lib/csl` functions and returns the row. `LibraryPage` applies
 * that row to the in-memory repository; no network request is made.
 */

import { citeKey } from '../lib/csl/citeKey';
import { deriveColumns, metadataComplete } from '../lib/csl/derive';
import type { CslItem } from '../lib/csl/types';
import { noteRefSourceFor } from '../lib/anchor/noteRef';
import {
  buildLibraryRows,
  filterLibraryRows,
  sortLibraryRows,
  type LibrarySort,
  type LibrarySortOrder,
} from '../features/library/libraryModel';
import { canTransition, legacyReadingStatus, type ReadingStatus } from '../lib/readingStatus';
import {
  IpcError,
  sourceDeletePayloadSchema,
  sourceLastReadSetPayloadSchema,
  sourcePdfReadPayloadSchema,
  sourceReadingStatusSetPayloadSchema,
  sourcesListPayloadSchema,
  updateSourceMetadataPayloadSchema,
  type SourceDeletePayload,
  type SourceDeleteResult,
  type SourceLastReadSetResult,
  type SourceListResult,
  type SourceListRow,
  type SourceMetadata,
  type SourcePdfReadPayload,
  type SourcePdfReadResult,
  type SourceReadingStatus,
  type SourceReadingStatusResult,
  type SourcesListPayload,
  type UpdateSourceMetadataResult,
  type UpdateSourceMetadataPayload,
} from './contracts';
import { invoke, isTauriRuntime } from './ipc';
import { repository } from '../db/memory';
import { listProjectSources } from './projects';
import { createBrowserByteStore } from './store';
import { readBrowserTags } from './tags';

/** The form builds CSL from its fields; validation happens in the service. */
export interface UpdateSourceMetadataInput {
  sourceId: string;
  csl: CslItem;
}

/**
 * Browser fallback reading status. The desktop row lives in `sources`; in a
 * browser the map is the session store, seeded from the repository's legacy
 * `status` so the sample library still shows a mix.
 */
const browserReadingStatus = new Map<string, ReadingStatus>();

/** Resets the browser status store; tests call this between cases. */
export function resetBrowserReadingStatus(): void {
  browserReadingStatus.clear();
}

/** The browser store's current status for one source, if a write happened. */
export function readBrowserReadingStatus(sourceId: string): ReadingStatus | undefined {
  return browserReadingStatus.get(sourceId);
}

/**
 * Browser fallback last-read stamps. The desktop column lives in `sources`; in a
 * browser the session map stands in so the chooser and the library sort still
 * see that a paper was opened.
 */
const browserLastReadAt = new Map<string, string>();

/** Resets the browser last-read store; tests call this between cases. */
export function resetBrowserLastReadAt(): void {
  browserLastReadAt.clear();
}

/** The browser store's timestamp for one source, if the reader opened it. */
export function readBrowserLastReadAt(sourceId: string): string | undefined {
  return browserLastReadAt.get(sourceId);
}

/**
 * The reader's view of one source: display fields plus the real cite key the
 * note composer writes into a body as `[@citeKey]`.
 */
export interface SourceOverview {
  id: string;
  title: string;
  authors: string[];
  year: number | null;
  venue: string | null;
  citeKey: string;
  /**
   * Stored `sources.abstract`, or null when the row has none. It is the brief
   * prompt's abstract block and part of the brief's `contentHash`, so the
   * reader must hash with the same value generation used. `sources_list`
   * already carries it, so reading it costs no extra call.
   */
  abstract: string | null;
  /**
   * When the reader last opened this paper; null means never. The desktop column
   * is `sources.last_read_at`, written by `source_last_read_set`.
   */
  lastReadAt: string | null;
  /**
   * The stored reading status, so the reader's chip starts from the library's
   * value instead of a per-tab guess. Browser rows seed from the legacy
   * `SourceStatus` until a manual change is made.
   */
  readingStatus: ReadingStatus;
}

/** A whitespace-only abstract is the same as none, for the prompt and the hash. */
function storedAbstract(value: string | null | undefined): string | null {
  return value !== null && value !== undefined && value.trim().length > 0 ? value : null;
}

/** Library list query; `hiddenIds` only applies to the browser fallback. */
export interface ListSourcesQuery {
  sort?: LibrarySort;
  order?: LibrarySortOrder;
  readingStatus?: ReadingStatus;
  tag?: string;
  /** Project scope: member papers only. Absent means every paper. */
  projectId?: string;
  /** Rows merged away in this session; the desktop query has no such concept. */
  hiddenIds?: ReadonlySet<string>;
}

function parseListQuery(query: ListSourcesQuery): SourcesListPayload {
  const input: Record<string, unknown> = {};
  if (query.sort !== undefined) input.sort = query.sort;
  if (query.order !== undefined) input.order = query.order;
  if (query.readingStatus !== undefined) input.readingStatus = query.readingStatus;
  if (query.tag !== undefined) input.tag = query.tag;
  if (query.projectId !== undefined) input.projectId = query.projectId;

  const parsed = sourcesListPayloadSchema.safeParse(input);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new IpcError({
      code: 'E_VALIDATION',
      message: first?.message ?? 'The library query is not valid.',
      details: {
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          code: issue.code,
        })),
      },
    });
  }
  return parsed.data;
}

async function listSourcesInBrowser(
  payload: SourcesListPayload,
  hiddenIds: ReadonlySet<string> | undefined,
): Promise<SourceListRow[]> {
  const projectMembers =
    payload.projectId === undefined ? null : new Set(await listProjectSources(payload.projectId));

  const sources = repository
    .listSources()
    .filter((source) => hiddenIds === undefined || !hiddenIds.has(source.id))
    .filter((source) => projectMembers === null || projectMembers.has(source.id));

  const rows = buildLibraryRows(sources, {
    readTags: (source) => readBrowserTags(source.id) ?? source.tags,
    readReadingStatus: (source) =>
      readBrowserReadingStatus(source.id) ?? legacyReadingStatus(source),
    readLastReadAt: (source) => readBrowserLastReadAt(source.id) ?? null,
  });

  return sortLibraryRows(
    filterLibraryRows(rows, {
      readingStatus: payload.readingStatus ?? null,
      tag: payload.tag ?? null,
    }),
    payload.sort,
    payload.order,
  );
}

/**
 * Lists live sources for the library table.
 *
 * Desktop: `sources_list` sorts and filters in SQLite. Browser: the same model
 * functions run over the shared in-memory repository, with the saved tag map
 * and reading-status map layered on top.
 */
export async function listSources(query: ListSourcesQuery = {}): Promise<SourceListRow[]> {
  const payload = parseListQuery(query);
  if (!isTauriRuntime()) {
    return listSourcesInBrowser(payload, query.hiddenIds);
  }

  const result = await invoke<SourceListResult>('sources_list', payload);
  return result.rows;
}

/**
 * One source with the fields the reader and its notes margin need.
 *
 * The desktop shell has no single-source command, so the row comes from
 * `sources_list`; the browser fallback reads the in-memory repository and
 * derives the cite key the same way the notes screen does. A missing id returns
 * null rather than throwing: the reader shows an honest "paper not found"
 * preview instead of the demo article.
 */
export async function getSourceOverview(sourceId: string): Promise<SourceOverview | null> {
  const id = sourceId.trim();
  if (id.length === 0) return null;

  if (!isTauriRuntime()) {
    const source = repository.getSource(id);
    if (source === undefined) return null;
    const venue = source.venue.trim();
    return {
      id: source.id,
      title: source.title,
      authors: [...source.authors],
      year: source.year,
      venue: venue.length > 0 ? venue : null,
      citeKey: noteRefSourceFor(source).citeKey,
      abstract: storedAbstract(source.abstract),
      lastReadAt: readBrowserLastReadAt(id) ?? null,
      readingStatus: readBrowserReadingStatus(id) ?? legacyReadingStatus(source),
    };
  }

  const row = (await listSources()).find((candidate) => candidate.id === id);
  if (row === undefined) return null;
  return {
    id: row.id,
    title: row.title,
    authors: row.authors.split('; ').filter((part) => part.length > 0),
    year: row.year,
    venue: row.container,
    citeKey: row.citeKey,
    abstract: storedAbstract(row.abstract),
    lastReadAt: row.lastReadAt,
    readingStatus: row.readingStatus,
  };
}

/** The library and reader write manual changes; automatic traffic keeps the rule. */
export interface ReadingStatusWriteOptions {
  /**
   * `true` is the user's explicit choice and writes in either direction.
   * Absent or `false` never downgrades.
   */
  manual?: boolean;
}

/**
 * Sets one source's reading status.
 *
 * Automatic writes (the reader's timers) never downgrade: a lower request
 * returns the stored status unchanged. A manual write (`{ manual: true }`) is
 * the user's explicit choice and stores exactly what was asked, so the library
 * can move a paper from `read` back to `unread`.
 *
 * The desktop command returns the stored status. The browser fallback applies
 * the same rule to its session map, so both paths answer alike.
 *
 * @throws {IpcError} `E_VALIDATION` for a bad status, `E_NOT_FOUND` for a
 * missing source.
 */
export async function setReadingStatus(
  sourceId: string,
  status: ReadingStatus,
  options: ReadingStatusWriteOptions = {},
): Promise<SourceReadingStatus> {
  const input: Record<string, unknown> = { sourceId, status };
  if (options.manual !== undefined) input.manual = options.manual;

  const parsed = sourceReadingStatusSetPayloadSchema.safeParse(input);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new IpcError({
      code: 'E_VALIDATION',
      message: first?.message ?? 'The reading status is not valid.',
      details: {
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          code: issue.code,
        })),
      },
    });
  }

  if (isTauriRuntime()) {
    const result = await invoke<SourceReadingStatusResult>(
      'source_reading_status_set',
      parsed.data,
    );
    return result.source;
  }

  const source = repository.getSource(parsed.data.sourceId);
  if (source === undefined) {
    throw new IpcError({
      code: 'E_NOT_FOUND',
      message: `No source with id ${parsed.data.sourceId}.`,
    });
  }

  const current = readBrowserReadingStatus(parsed.data.sourceId) ?? legacyReadingStatus(source);
  const effective =
    parsed.data.manual === true
      ? parsed.data.status
      : canTransition(current, parsed.data.status)
        ? parsed.data.status
        : current;
  browserReadingStatus.set(parsed.data.sourceId, effective);

  return {
    sourceId: parsed.data.sourceId,
    readingStatus: effective,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Records that the reader opened one paper.
 *
 * Desktop: `source_last_read_set` stamps `sources.last_read_at` with the
 * current UTC time. Browser: the session map stands in for the column, and an
 * unknown id is `E_NOT_FOUND` like the desktop path, so the caller can treat
 * both answers alike.
 *
 * @throws {IpcError} `E_VALIDATION` for a blank id, `E_NOT_FOUND` when no live
 * source has that id.
 */
export async function setSourceLastRead(id: string): Promise<SourceLastReadSetResult> {
  const parsed = sourceLastReadSetPayloadSchema.safeParse({ id });
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new IpcError({
      code: 'E_VALIDATION',
      message: first?.message ?? 'A source id is required.',
      details: {
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          code: issue.code,
        })),
      },
    });
  }

  if (isTauriRuntime()) {
    return invoke<SourceLastReadSetResult>('source_last_read_set', parsed.data);
  }

  const sourceId = parsed.data.id;
  if (repository.getSource(sourceId) === undefined) {
    throw new IpcError({
      code: 'E_NOT_FOUND',
      message: `No source with id ${sourceId}.`,
    });
  }

  const lastReadAt = new Date().toISOString();
  browserLastReadAt.set(sourceId, lastReadAt);

  return { id: sourceId, lastReadAt };
}

/** Deleting a paper is soft and desktop-only. */
export const SOURCE_DELETE_NEEDS_DESKTOP_MESSAGE =
  'Deleting papers needs the desktop app; a browser cannot change the library on disk.';

function parseDeletePayload(input: unknown): SourceDeletePayload {
  const parsed = sourceDeletePayloadSchema.safeParse(input);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new IpcError({
      code: 'E_VALIDATION',
      message: first?.message ?? 'A source id is required.',
      details: {
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          code: issue.code,
        })),
      },
    });
  }
  return parsed.data;
}

/**
 * Soft-deletes one paper: it stops appearing in lists, search and projects,
 * while its notes, briefs and stored files stay on disk for the purge job.
 *
 * @throws {IpcError} `E_VALIDATION` in browser mode (there is no library on
 * disk), or from Rust for an unknown or already-deleted source.
 */
export async function deleteSource(sourceId: string): Promise<SourceDeleteResult> {
  const payload = parseDeletePayload({ sourceId });
  if (!isTauriRuntime()) {
    throw new IpcError({ code: 'E_VALIDATION', message: SOURCE_DELETE_NEEDS_DESKTOP_MESSAGE });
  }

  return invoke<SourceDeleteResult>('source_delete', payload);
}

/** One stored PDF, decoded, with the lowercase SHA-256 recorded at import. */
export interface SourcePdf {
  bytes: Uint8Array;
  sha256: string;
}

function parseSourcePdfPayload(input: unknown): SourcePdfReadPayload {
  const parsed = sourcePdfReadPayloadSchema.safeParse(input);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new IpcError({
      code: 'E_VALIDATION',
      message: first?.message ?? 'A source id is required.',
      details: {
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          code: issue.code,
        })),
      },
    });
  }
  return parsed.data;
}

function decodeSourcePdf(result: SourcePdfReadResult): SourcePdf {
  let bytes: Uint8Array;
  try {
    bytes = decodeBase64(result.bytesBase64);
  } catch {
    throw new IpcError({
      code: 'E_INTERNAL',
      message: 'The stored PDF could not be decoded.',
    });
  }

  if (bytes.length !== result.bytes) {
    throw new IpcError({
      code: 'E_INTERNAL',
      message: 'The stored PDF does not match its recorded size.',
    });
  }

  return { bytes, sha256: result.sha256 };
}

/**
 * Reads one source's stored PDF for the reader.
 *
 * Desktop: `source_pdf_read` returns the bytes base64-encoded with the hash
 * recorded at import; the payload is decoded here and its length checked before
 * pdf.js sees it. Browser: the in-memory byte store is the only place a PDF can
 * live, so a library paper with no dropped file is an honest `E_NOT_FOUND`.
 *
 * @throws {IpcError} `E_VALIDATION` for a blank id, `E_NOT_FOUND` when the
 * source has no stored PDF, `E_INTERNAL` for an undecodable response.
 */
export async function readSourcePdf(sourceId: string): Promise<SourcePdf> {
  const payload = parseSourcePdfPayload({ sourceId });
  if (!isTauriRuntime()) {
    return decodeSourcePdf(await sourcePdfReadFallback(payload));
  }

  const result = await invoke<SourcePdfReadResult>('source_pdf_read', payload);
  return decodeSourcePdf(result);
}

/**
 * Browser-mode `source_pdf_read` response, also used by `ipcRegistry` so a
 * direct mock invoke answers exactly like the service. Bytes come from the
 * in-memory store; nothing here can reach a file on disk.
 */
export async function sourcePdfReadFallback(payload: unknown): Promise<SourcePdfReadResult> {
  const parsed = parseSourcePdfPayload(payload);

  let bytes: Uint8Array;
  try {
    bytes = await createBrowserByteStore().read(parsed.sourceId);
  } catch (error) {
    if (error instanceof IpcError) throw error;
    throw new IpcError({
      code: 'E_NOT_FOUND',
      message: `No stored PDF for source ${parsed.sourceId}.`,
    });
  }

  return {
    bytesBase64: encodeBase64(bytes),
    sha256: await sha256Hex(bytes),
    bytes: bytes.length,
  };
}

/**
 * Portable base64 decode. `atob` is present in browsers and Node 22, while
 * `Uint8Array.fromBase64` is not available in every supported WebView2.
 */
function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

/** Inverse of `decodeBase64`, chunked so a large PDF never meets a spread limit. */
function encodeBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkBytes = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkBytes));
  }
  return btoa(binary);
}

/** Lowercase SHA-256 of the bytes, matching `source_files.sha256`. */
async function sha256Hex(bytes: Uint8Array): Promise<string> {
  // Copy into a plain ArrayBuffer-backed view: DOM typings reject the
  // ArrayBufferLike-backed views that cross the store seam.
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(bytes));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function validate(input: UpdateSourceMetadataInput): UpdateSourceMetadataPayload {
  const parsed = updateSourceMetadataPayloadSchema.safeParse(input);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new IpcError({
      code: 'E_VALIDATION',
      message: first?.message ?? 'The metadata is not valid CSL-JSON.',
      details: {
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          code: issue.code,
        })),
      },
    });
  }
  return parsed.data;
}

/**
 * Saves edited metadata and returns the updated source row.
 *
 * @throws {IpcError} `E_VALIDATION` before sending, or the command's own error
 * code (`E_NOT_FOUND`, `E_INTERNAL`) from the desktop shell.
 */
export async function updateSourceMetadata(
  input: UpdateSourceMetadataInput,
): Promise<SourceMetadata> {
  const payload = validate(input);
  if (!isTauriRuntime()) {
    return updateSourceMetadataInBrowser(payload);
  }

  const result = await invoke<UpdateSourceMetadataResult>('update_source_metadata', payload);
  return result.source;
}

/** Browser-only derivation; the caller persists the returned row in memory. */
export function updateSourceMetadataInBrowser(
  payload: UpdateSourceMetadataPayload,
): SourceMetadata {
  const columns = deriveColumns(payload.csl);
  return {
    id: payload.sourceId,
    csl: payload.csl,
    citeKey: citeKey(payload.csl),
    title: columns.title,
    authors: columns.authors,
    year: columns.year,
    container: columns.container,
    doi: trimmedOrNull(payload.csl.DOI),
    url: trimmedOrNull(payload.csl.URL),
    metadataIncomplete: !metadataComplete(payload.csl),
    updatedAt: new Date().toISOString(),
  };
}

function trimmedOrNull(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed.length > 0 ? trimmed : null;
}
