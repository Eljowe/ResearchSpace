/**
 * The brief persistence seam (TASKS M2-08/M2-09).
 *
 * Generation used to call the renderer repository directly (`saveBrief`,
 * `getBrief`). This module is the one place that decides where a brief lives:
 * SQLite through `brief_save` / `brief_get` / `briefs_list` in the Tauri shell,
 * and the existing in-memory repository in the browser build. Both backends
 * implement the same cache rule: a record is a hit only when all of
 * `(contentHash, promptVersion, model)` matches.
 *
 * `load(sourceId)` returns the latest stored brief for the reader's reopen
 * path; `load(sourceId, key)` is the exact cache lookup generation uses.
 */

import type { BriefCacheKey, BriefRecord, Repository } from '../../lib/db/types';
import { repository as memoryRepository } from '../../db/memory';
import {
  BRIEF_JSON_MAX_LENGTH,
  briefGetPayloadSchema,
  briefSavePayloadSchema,
  briefsListPayloadSchema,
  type BriefGetResult,
  type BriefResult,
  type BriefsListResult,
} from '../contracts';
import { invoke, isTauriRuntime } from '../ipc';

/** Persistence needed by the brief pipeline and the reader. */
export interface BriefStore {
  /** Latest brief for a source, or the exact cache-key match when given. */
  load(sourceId: string, key?: BriefCacheKey): Promise<BriefRecord | null>;
  /** Upsert on the cache triple; returns the stored record. */
  save(record: BriefRecord): Promise<BriefRecord>;
  /** Stored briefs, newest first; optionally one source's. */
  list(sourceId?: string): Promise<BriefRecord[]>;
}

/** True when two records occupy the same cache key. */
export function sameCacheKey(record: BriefRecord, key: BriefCacheKey): boolean {
  return (
    record.contentHash === key.contentHash &&
    record.promptVersion === key.promptVersion &&
    record.model === key.model
  );
}

function newestFirst(a: BriefRecord, b: BriefRecord): number {
  return b.createdAt.localeCompare(a.createdAt);
}

/**
 * Browser build: the current in-memory repository, unchanged. The repository
 * still owns cloning and the deterministic id.
 */
export function createBrowserBriefStore(repository: Repository = memoryRepository): BriefStore {
  return {
    async load(sourceId, key) {
      if (key !== undefined) {
        return repository.getBrief(sourceId, key) ?? null;
      }
      const [latest] = repository.listBriefs(sourceId);
      return latest ?? null;
    },

    async save(record) {
      return repository.saveBrief(record);
    },

    async list(sourceId) {
      if (sourceId !== undefined) {
        return repository.listBriefs(sourceId);
      }
      return repository
        .listSources()
        .flatMap((source) => repository.listBriefs(source.id))
        .sort(newestFirst);
    },
  };
}

/** Desktop build: IPC to the Rust commands, every payload zod-checked. */
export function createTauriBriefStore(): BriefStore {
  return {
    async load(sourceId, key) {
      const payload = briefGetPayloadSchema.parse(
        key === undefined
          ? { sourceId }
          : {
              sourceId,
              contentHash: key.contentHash,
              promptVersion: key.promptVersion,
              model: key.model,
            },
      );
      const result = await invoke<BriefGetResult>('brief_get', payload);
      return result.brief;
    },

    async save(record) {
      const payload = briefSavePayloadSchema.parse({
        sourceId: record.sourceId,
        contentHash: record.contentHash,
        promptVersion: record.promptVersion,
        model: record.model,
        provider: record.provider,
        briefJson: JSON.stringify(record.brief),
        anchors: record.anchors,
        coverage: record.coverage,
        usage: record.usage,
        attempts: record.attempts,
        createdAt: record.createdAt,
      });
      if (payload.briefJson.length > BRIEF_JSON_MAX_LENGTH) {
        // The schema caps this already; the explicit check keeps the Rust cap
        // and the renderer cap named in one place.
        throw new Error('The brief body is too large to store.');
      }
      const result = await invoke<BriefResult>('brief_save', payload);
      return result.brief;
    },

    async list(sourceId) {
      const payload = briefsListPayloadSchema.parse(sourceId === undefined ? {} : { sourceId });
      const result = await invoke<BriefsListResult>('briefs_list', payload);
      return result.briefs;
    },
  };
}

/** Picks the store for the runtime; the browser build keeps today's memory seam. */
export function createBriefStore(): BriefStore {
  return isTauriRuntime() ? createTauriBriefStore() : createBrowserBriefStore();
}
