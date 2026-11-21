/**
 * Duplicate detection, second-file linking, and source merge.
 *
 * Desktop: the three commands in `src-tauri/src/commands/merge.rs` do the work
 * in SQLite. A plain browser has no database, so the fallback remaps the
 * in-memory annotation and board stores and folds the tag overlay through the
 * tags service's browser store. The desktop path is the authority; the browser
 * path exists so `npm run dev` and browser tests keep working.
 */

import { repository as defaultRepository } from '../db/memory';
import type { Repository, Source } from '../lib/db/types';
import type { CslItem } from '../lib/csl/types';
import { normalizeTags } from '../features/library/tagModel';
import { normalizeDoi } from '../features/library/mergeModel';
import {
  IpcError,
  duplicateStatusPayloadSchema,
  duplicateStatusSchema,
  linkSourceFilePayloadSchema,
  mergeDuplicatePayloadSchema,
  sourceMetadataSchema,
  type DuplicateStatus,
  type DuplicateStatusPayload,
  type LinkSourceFileResult,
  type SourceMetadata,
} from './contracts';
import { invoke, isTauriRuntime } from './ipc';
import { readBrowserTags, setSourceTags } from './tags';

/** The repository methods the browser merge fallback needs. */
export type MergeRepository = Pick<
  Repository,
  | 'getSource'
  | 'listSources'
  | 'listAnnotations'
  | 'addAnnotation'
  | 'removeAnnotation'
  | 'listBoardNodes'
  | 'saveBoardNodes'
>;

/** Seams for the browser fallback; tests replace them with seeded fakes. */
export interface BrowserMergeDeps {
  repository?: MergeRepository;
  readTags?: (sourceId: string) => readonly string[] | undefined;
  writeTags?: (sourceId: string, tags: readonly string[]) => Promise<unknown>;
}

/**
 * Absorbed ids in the browser session. The shared memory repository has no
 * delete, so the library filters these out of its list after a merge; the
 * desktop build filters on `sources.deleted_at` instead.
 */
const browserAbsorbedIds = new Set<string>();

/** Browser-only: ids merged away in this session. */
export function hiddenBrowserSourceIds(): ReadonlySet<string> {
  return browserAbsorbedIds;
}

/** Resets the browser hide set; tests call this between cases. */
export function resetBrowserMerges(): void {
  browserAbsorbedIds.clear();
}

function payloadError(error: {
  issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>;
}): IpcError {
  const first = error.issues[0];
  return new IpcError({
    code: 'E_VALIDATION',
    message: first?.message ?? 'The request is not valid.',
    details: {
      issues: error.issues.map((issue) => ({
        path: issue.path.join('.'),
        code: 'invalid',
      })),
    },
  });
}

function metadataFor(source: Source): SourceMetadata {
  const csl: CslItem = {
    id: source.id,
    type: 'document',
    title: source.title,
  };
  if (source.year !== null) {
    csl.issued = { 'date-parts': [[source.year]] };
  }
  if (source.authors.length > 0) {
    csl.author = source.authors.map((name) => ({ literal: name }));
  }

  const doi = source.doi ?? null;
  const metadata = {
    id: source.id,
    csl,
    citeKey: source.id,
    title: source.title,
    authors: source.authors.join('; '),
    year: source.year,
    container: source.venue.length > 0 ? source.venue : null,
    doi,
    url: null,
    metadataIncomplete: source.authors.length === 0 || source.year === null,
    updatedAt: new Date().toISOString(),
  };

  return sourceMetadataSchema.parse(metadata);
}

/**
 * Checks whether a candidate already exists.
 *
 * Browser: only the DOI is knowable (there is no hash store), matched against
 * the current repository rows. Desktop: the Rust command checks the hash first.
 */
export async function checkDuplicate(
  candidate: DuplicateStatusPayload,
  deps: BrowserMergeDeps = {},
): Promise<DuplicateStatus> {
  const parsed = duplicateStatusPayloadSchema.safeParse(candidate);
  if (!parsed.success) {
    throw payloadError(parsed.error);
  }

  if (isTauriRuntime()) {
    return invoke<DuplicateStatus>('duplicate_status', parsed.data);
  }

  const repository = deps.repository ?? defaultRepository;
  const doi = normalizeDoi(parsed.data.doi);
  if (doi !== null) {
    const match = repository
      .listSources()
      .find((source) => normalizeDoi(source.doi ?? null) === doi);
    if (match !== undefined) {
      return duplicateStatusSchema.parse({ kind: 'same-doi', existingSourceId: match.id });
    }
  }

  return duplicateStatusSchema.parse({ kind: 'none', existingSourceId: null });
}

/**
 * Merges `absorbId` into `keepId`, remapping every stored reference.
 *
 * `keepId === absorbId` is an idempotent no-op: the import dialog uses it when
 * the dropped file is already the paper's original.
 *
 * @throws {IpcError} `E_VALIDATION` for bad ids, `E_NOT_FOUND` for a missing
 * source, `E_INTERNAL` when the transaction fails.
 */
export async function mergeDuplicate(
  keepId: string,
  absorbId: string,
  deps: BrowserMergeDeps = {},
): Promise<SourceMetadata> {
  const parsed = mergeDuplicatePayloadSchema.safeParse({ keepId, absorbId });
  if (!parsed.success) {
    throw payloadError(parsed.error);
  }

  if (!isTauriRuntime()) {
    return mergeDuplicateInBrowser(parsed.data.keepId, parsed.data.absorbId, deps);
  }

  const result = await invoke<{ source: SourceMetadata }>('merge_duplicate', parsed.data);
  return result.source;
}

/**
 * Browser fallback: moves annotations, board paper nodes, and the tag overlay
 * from the absorbed id to the keeper. The repository owns the source rows, so
 * the library screen hides the absorbed row itself after this succeeds.
 */
export async function mergeDuplicateInBrowser(
  keepId: string,
  absorbId: string,
  deps: BrowserMergeDeps = {},
): Promise<SourceMetadata> {
  const repository = deps.repository ?? defaultRepository;
  const readTags = deps.readTags ?? readBrowserTags;
  const writeTags = deps.writeTags ?? setSourceTags;

  const keep = repository.getSource(keepId);
  if (keep === undefined) {
    throw new IpcError({
      code: 'E_NOT_FOUND',
      message: `No source with id ${keepId}.`,
    });
  }

  if (keepId !== absorbId) {
    for (const annotation of repository.listAnnotations(absorbId)) {
      repository.removeAnnotation(annotation.id);
      repository.addAnnotation({
        ...annotation,
        sourceId: keepId,
        anchor: { ...annotation.anchor, sourceId: keepId },
      });
    }

    const movedNodes = repository
      .listBoardNodes()
      .filter((node) => node.kind === 'paper' && node.refId === absorbId)
      .map((node) => ({ ...node, refId: keepId }));
    if (movedNodes.length > 0) {
      repository.saveBoardNodes(movedNodes);
    }

    const absorbTags = readTags(absorbId) ?? [];
    if (absorbTags.length > 0) {
      const mergedTags = normalizeTags([...(readTags(keepId) ?? []), ...absorbTags]);
      await writeTags(keepId, mergedTags);
      await writeTags(absorbId, []);
    }

    browserAbsorbedIds.add(absorbId);
  }

  return metadataFor(keep);
}

/**
 * Links a second PDF to an existing source (same DOI, different bytes).
 *
 * @throws {IpcError} `E_VALIDATION` for a bad path or a file already owned by
 * another paper; `E_NOT_FOUND` for a missing source.
 */
export async function linkSourceFile(
  sourceId: string,
  path: string,
): Promise<LinkSourceFileResult> {
  const parsed = linkSourceFilePayloadSchema.safeParse({ sourceId, path });
  if (!parsed.success) {
    throw payloadError(parsed.error);
  }

  if (!isTauriRuntime()) {
    throw new IpcError({
      code: 'E_VALIDATION',
      message: 'Linking a second PDF needs the desktop app.',
    });
  }

  return invoke<LinkSourceFileResult>('link_source_file', parsed.data);
}
