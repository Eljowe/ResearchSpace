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
import {
  buildLibraryRows,
  filterLibraryRows,
  legacyReadingStatus,
  sortLibraryRows,
  type LibrarySort,
  type LibrarySortOrder,
} from '../features/library/libraryModel';
import { canTransition, type ReadingStatus } from '../lib/readingStatus';
import {
  IpcError,
  sourceReadingStatusSetPayloadSchema,
  sourcesListPayloadSchema,
  updateSourceMetadataPayloadSchema,
  type SourceListResult,
  type SourceListRow,
  type SourceMetadata,
  type SourceReadingStatus,
  type SourceReadingStatusResult,
  type SourcesListPayload,
  type UpdateSourceMetadataResult,
  type UpdateSourceMetadataPayload,
} from './contracts';
import { invoke, isTauriRuntime } from './ipc';
import { repository } from '../db/memory';
import { listCollectionMembers } from './collections';
import { listProjectSources } from './projects';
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

/** Library list query; `hiddenIds` only applies to the browser fallback. */
export interface ListSourcesQuery {
  sort?: LibrarySort;
  order?: LibrarySortOrder;
  readingStatus?: ReadingStatus;
  collectionId?: string;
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
  if (query.collectionId !== undefined) input.collectionId = query.collectionId;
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

  const memberIds =
    payload.collectionId === undefined
      ? null
      : new Set(await listCollectionMembers(payload.collectionId));

  const rows = buildLibraryRows(sources, {
    readTags: (source) => readBrowserTags(source.id) ?? source.tags,
    readReadingStatus: (source) =>
      readBrowserReadingStatus(source.id) ?? legacyReadingStatus(source),
  });

  return sortLibraryRows(
    filterLibraryRows(rows, {
      readingStatus: payload.readingStatus ?? null,
      tag: payload.tag ?? null,
      memberIds,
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
 * Sets one source's reading status, never downgrading.
 *
 * The desktop command returns the stored status, which is the current one when
 * the request was a downgrade. The browser fallback applies `canTransition`
 * before writing, so both paths answer the same way.
 *
 * @throws {IpcError} `E_VALIDATION` for a bad status, `E_NOT_FOUND` for a
 * missing source.
 */
export async function setReadingStatus(
  sourceId: string,
  status: ReadingStatus,
): Promise<SourceReadingStatus> {
  const parsed = sourceReadingStatusSetPayloadSchema.safeParse({ sourceId, status });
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
  const effective = canTransition(current, parsed.data.status) ? parsed.data.status : current;
  browserReadingStatus.set(parsed.data.sourceId, effective);

  return {
    sourceId: parsed.data.sourceId,
    readingStatus: effective,
    updatedAt: new Date().toISOString(),
  };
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
