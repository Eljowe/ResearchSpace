/**
 * Tags for one source.
 *
 * Desktop: `source_tags_set` writes `sources.tags_json` and returns the updated
 * row, so one call is both the write and the read-back. A plain browser has no
 * SQLite, so `browserTags` keeps the same map in memory for the session.
 *
 * Rules are applied before sending, exactly as `db::tags::set_source_tags`
 * applies them: trim, drop empties, dedupe case-insensitively, and reject more
 * than `TAG_LIMIT` with `E_VALIDATION` and `details.max`.
 */

import { normalizeTags } from '../features/library/tagModel';
import {
  IpcError,
  TAG_LIMIT,
  sourceTagsSetPayloadSchema,
  type SourceTags,
  type SourceTagsResult,
  type SourceTagsSetPayload,
} from './contracts';
import { invoke, isTauriRuntime } from './ipc';

/**
 * Browser fallback store. Seam: on the desktop this map is replaced by the
 * `sources` row; the repository/IPC boundary is the only thing that changes.
 */
const browserTags = new Map<string, string[]>();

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
  const tags = browserTags.get(sourceId);
  return tags === undefined ? undefined : [...tags];
}

function limitError(): IpcError {
  return new IpcError({
    code: 'E_VALIDATION',
    message: `A paper can carry at most ${TAG_LIMIT} tags.`,
    details: { field: 'tags', max: TAG_LIMIT },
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
    const first = parsed.error.issues[0];
    throw new IpcError({
      code: 'E_VALIDATION',
      message: first?.message ?? 'The tags are not valid.',
      details: {
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          code: issue.code,
        })),
      },
    });
  }

  const payload: SourceTagsSetPayload = parsed.data;

  if (!isTauriRuntime()) {
    browserTags.set(payload.sourceId, [...payload.tags]);
    return {
      sourceId: payload.sourceId,
      tags: [...payload.tags],
      updatedAt: new Date().toISOString(),
    };
  }

  const result = await invoke<SourceTagsResult>('source_tags_set', payload);
  return result.source;
}
