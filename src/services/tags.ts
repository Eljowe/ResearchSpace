/**
 * Tags for one source.
 *
 * Desktop: `source_tags_set` writes `sources.tags_json` and returns the updated
 * row, and `source_tags_get` reads the same row without touching it. A plain
 * browser has no SQLite, so `browserTags` keeps the same map in memory for the
 * session.
 *
 * Rules are applied before sending, exactly as `db::tags::set_source_tags`
 * applies them: trim, drop empties, dedupe case-insensitively, and reject more
 * than `TAG_LIMIT` with `E_VALIDATION` and `details.max`.
 */

import type { ZodIssue } from 'zod';
import { normalizeTags } from '../lib/tags';
import {
  IpcError,
  TAG_LIMIT,
  sourceTagsGetPayloadSchema,
  sourceTagsSetPayloadSchema,
  type SourceTags,
  type SourceTagsResult,
  type SourceTagsSetPayload,
} from './contracts';
import { invoke, isTauriRuntime } from './ipc';

/** One source's browser-mode row: the tags plus when they were last written. */
interface BrowserTagRow {
  tags: string[];
  updatedAt: string;
}

/**
 * Browser fallback store. Seam: on the desktop this map is replaced by the
 * `sources` row; the repository/IPC boundary is the only thing that changes.
 */
const browserTags = new Map<string, BrowserTagRow>();

/** Resets the browser fallback store; tests call this between cases. */
export function resetBrowserTags(): void {
  browserTags.clear();
}

/**
 * The browser store's current tags for one source.
 *
 * Tests use this to assert the fallback round trip; the UI reads tags from the
 * library row instead.
 */
export function readBrowserTags(sourceId: string): readonly string[] | undefined {
  const row = browserTags.get(sourceId);
  return row === undefined ? undefined : [...row.tags];
}

function limitError(): IpcError {
  return new IpcError({
    code: 'E_VALIDATION',
    message: `A paper can carry at most ${TAG_LIMIT} tags.`,
    details: { field: 'tags', max: TAG_LIMIT },
  });
}

function invalidPayload(issues: readonly ZodIssue[]): IpcError {
  return new IpcError({
    code: 'E_VALIDATION',
    message: issues[0]?.message ?? 'The tags are not valid.',
    details: {
      issues: issues.map((issue) => ({
        path: issue.path.join('.'),
        code: issue.code,
      })),
    },
  });
}

/**
 * Replaces the tags of one source and returns the stored row.
 *
 * @throws {IpcError} `E_VALIDATION` for an empty id, an over-long list, or a
 * blank tag the normaliser could not keep; `E_NOT_FOUND` when the source is
 * missing or deleted.
 */
export async function setSourceTags(
  sourceId: string,
  tags: readonly string[],
): Promise<SourceTags> {
  const normalized = normalizeTags(tags);
  if (normalized.length > TAG_LIMIT) {
    throw limitError();
  }

  const parsed = sourceTagsSetPayloadSchema.safeParse({
    sourceId,
    tags: normalized,
  });
  if (!parsed.success) {
    throw invalidPayload(parsed.error.issues);
  }

  const payload: SourceTagsSetPayload = parsed.data;

  if (!isTauriRuntime()) {
    const row: BrowserTagRow = {
      tags: [...payload.tags],
      updatedAt: new Date().toISOString(),
    };
    browserTags.set(payload.sourceId, row);
    return {
      sourceId: payload.sourceId,
      tags: [...row.tags],
      updatedAt: row.updatedAt,
    };
  }

  const result = await invoke<SourceTagsResult>('source_tags_set', payload);
  return result.source;
}

/**
 * Reads one source's tags without listing the library.
 *
 * A browser session that never wrote tags for the id answers with an empty
 * list, mirroring a stored row that carries none.
 *
 * @throws {IpcError} `E_VALIDATION` for an empty id; `E_NOT_FOUND` when the
 * source is missing or deleted on the desktop.
 */
export async function getSourceTags(sourceId: string): Promise<SourceTags> {
  const parsed = sourceTagsGetPayloadSchema.safeParse({ sourceId });
  if (!parsed.success) {
    throw invalidPayload(parsed.error.issues);
  }

  const payload = parsed.data;

  if (!isTauriRuntime()) {
    const row = browserTags.get(payload.sourceId);
    return {
      sourceId: payload.sourceId,
      tags: row === undefined ? [] : [...row.tags],
      updatedAt: row?.updatedAt ?? new Date().toISOString(),
    };
  }

  const result = await invoke<SourceTagsResult>('source_tags_get', payload);
  return result.source;
}
