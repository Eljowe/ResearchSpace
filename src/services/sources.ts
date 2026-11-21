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
  IpcError,
  updateSourceMetadataPayloadSchema,
  type SourceMetadata,
  type UpdateSourceMetadataResult,
  type UpdateSourceMetadataPayload,
} from './contracts';
import { invoke, isTauriRuntime } from './ipc';

/** The form builds CSL from its fields; validation happens in the service. */
export interface UpdateSourceMetadataInput {
  sourceId: string;
  csl: CslItem;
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
