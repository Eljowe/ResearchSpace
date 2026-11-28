/**
 * The extraction cache (TASKS M8-02).
 *
 * A PDF is extracted once; `text.json` and `layout.json` beside it hold the
 * effective extraction so reopening never re-runs pdf.js (and, once OCR lands,
 * never re-recognises pages). Rust owns the files, the paths, and the cache key:
 * `sha256(extractorVersion + "\0" + sources.content_hash)`. The entry's wire
 * shape lives in `contracts.ts` with every other command contract; this module
 * parses every response at the IPC boundary and decides what a cache problem
 * means to the caller — always a miss, never a failed load.
 *
 * A hit needs both halves, both parse, their keys agree, and their key is the
 * expected one. Anything else is a whole miss; a stale entry is simply
 * overwritten by the next extraction.
 */

import { z } from 'zod';

import { ocrExtractorVersion } from '../../lib/ocr/merge';
import type { ExtractOptions } from './extract';
import type { PdfExtractor } from './extractor';
import { extractionResultSchema, type ExtractionResult } from './schema';
import {
  extractionCacheReadSchema,
  extractionCacheWriteResultSchema,
  parseCommandResult,
  toCommandError,
  type CachedLayout,
  type CachedTextExtraction,
  type ExtractionCacheRead,
} from '../contracts';
import { invoke } from '../ipc';

/**
 * The cache entry's wire schemas live in `contracts.ts` beside every other
 * command contract; these re-exports keep the cache's own surface here.
 */
export {
  EXTRACT_HASH_PATTERN,
  EXTRACTION_CACHE_MISS_REASONS,
  cachedLayoutSchema,
  cachedTextExtractionSchema,
  extractionCacheMissReasonSchema,
  extractionCacheReadSchema,
  extractionCacheWriteResultSchema,
} from '../contracts';

export type {
  CachedLayout,
  CachedTextExtraction,
  ExtractionCacheMissReason,
  ExtractionCacheRead,
  ExtractionCacheWriteResult,
} from '../contracts';

/** Both halves of the cache, as one object the writer hands to the IPC seam. */
export interface CachedExtractionPayload {
  text: CachedTextExtraction;
  layout: CachedLayout;
}

/**
 * The cache transport. The default goes through `services/ipc.invoke`; tests
 * inject one so no command is called.
 */
export interface ExtractionCacheIpc {
  read(sourceId: string, extractorVersion: string): Promise<unknown>;
  write(input: {
    sourceId: string;
    extractorVersion: string;
    text: CachedTextExtraction;
    layout: CachedLayout;
  }): Promise<unknown>;
}

/** Warning returned when the stored extraction could not be used. */
export const CACHE_READ_WARNING = 'The stored extraction was unreadable and has been recomputed.';

/** Warning returned when the extraction could not be written. */
export const CACHE_WRITE_WARNING =
  'The extraction could not be cached; it will be recomputed next time.';

/**
 * The live transport. `services/ipc.invoke` calls Rust in Tauri and the
 * in-memory registry fixture in a browser, so both runtimes take one path and
 * one set of zod contracts.
 */
const invokeExtractionCacheIpc: ExtractionCacheIpc = {
  read: (sourceId, extractorVersion) =>
    invoke('extraction_cache_read', { sourceId, extractorVersion }),

  write: (input) => invoke('extraction_cache_write', input),
};

/**
 * The cache for the current runtime: on disk in Tauri, an in-memory fixture in
 * a browser (see `ipcRegistry`). The fixture is never persisted.
 */
export function defaultExtractionCacheIpc(): ExtractionCacheIpc {
  return invokeExtractionCacheIpc;
}

async function invokeCommand<T>(schema: z.ZodType<T>, call: () => Promise<unknown>): Promise<T> {
  let raw: unknown;
  try {
    raw = await call();
  } catch (error) {
    throw toCommandError(error);
  }
  return parseCommandResult(schema, raw);
}

/**
 * Reads one source's cached extraction. A cache that misses, or a source with
 * no file hash, is a `miss`; only a transport failure throws.
 */
export async function readExtractionCache(
  sourceId: string,
  extractorVersion: string,
  ipc: ExtractionCacheIpc = invokeExtractionCacheIpc,
): Promise<ExtractionCacheRead> {
  return invokeCommand(extractionCacheReadSchema, () => ipc.read(sourceId, extractorVersion));
}

/**
 * Writes both halves of one extraction and returns the cache key Rust computed.
 *
 * @throws {IpcError} when the write fails; callers treat that as a warning.
 */
export async function writeExtractionCache(
  sourceId: string,
  extractorVersion: string,
  payload: CachedExtractionPayload,
  ipc: ExtractionCacheIpc = invokeExtractionCacheIpc,
): Promise<string> {
  const result = await invokeCommand(extractionCacheWriteResultSchema, () =>
    ipc.write({ sourceId, extractorVersion, ...payload }),
  );
  return result.extractHash;
}

/** Splits a parsed extraction into the two cache payloads. */
export function cachePayloadOf(extraction: ExtractionResult): CachedExtractionPayload {
  return {
    text: {
      extractorVersion: extraction.extractorVersion,
      docText: extraction.docText,
      pages: extraction.pages,
      warnings: extraction.warnings,
    },
    layout: extraction.layout,
  };
}

export interface LoadExtractionInput {
  sourceId: string;
  bytes: Uint8Array;
  extractor: PdfExtractor;
  /** Passed to `extractor.extract`; the renderer supplies its pdf.js handle here. */
  extractOptions?: ExtractOptions;
  /**
   * Cache transport. Omitted: `defaultExtractionCacheIpc()` — on disk in Tauri,
   * the in-memory registry fixture in a browser. `null` disables it explicitly,
   * for callers that must not touch the cache.
   */
  ipc?: ExtractionCacheIpc | null;
}

export interface LoadedExtraction {
  extraction: ExtractionResult;
  /** True when the extraction came from disk and the extractor never ran. */
  fromCache: boolean;
  /** A cache problem the user may need to know about; never a load failure. */
  warning?: string;
}

/**
 * The keys a stored entry may be filed under, most complete first.
 *
 * OCR writes its merged extraction under `ocrExtractorVersion(base)`, while the
 * extractor's own pass is filed under `base`. A reopened paper must look for the
 * recognised entry first or the OCR text is never seen again. Both keys embed
 * the base version and the cache key embeds the file hash, so bumping either
 * still invalidates every candidate.
 */
function cacheVersions(version: string): string[] {
  if (version.length === 0 || version.includes('+ocr:')) return [version];
  return [ocrExtractorVersion(version), version];
}

/**
 * Loads one source's extraction: the cache when it is valid, otherwise the
 * extractor, whose result is then written back.
 *
 * A read failure, a miss, and a payload that no longer parses all end the same
 * way — extract and overwrite. A write failure still returns the extraction.
 */
export async function loadExtraction(input: LoadExtractionInput): Promise<LoadedExtraction> {
  const ipc = input.ipc === undefined ? defaultExtractionCacheIpc() : input.ipc;
  let warning: string | undefined;

  if (ipc !== null) {
    for (const version of cacheVersions(input.extractor.version)) {
      try {
        const read = await readExtractionCache(input.sourceId, version, ipc);
        if (read.state === 'hit') {
          const extraction = extractionResultSchema.parse({
            ...read.text,
            layout: read.layout,
          });
          return { extraction, fromCache: true };
        }
      } catch {
        // A cache that cannot be read is a miss, not an error: the extraction is
        // recomputed below and the entry is replaced.
        warning = CACHE_READ_WARNING;
      }
    }
  }

  const extraction = await input.extractor.extract(input.bytes, input.extractOptions);

  if (ipc !== null) {
    try {
      await writeExtractionCache(
        input.sourceId,
        input.extractor.version,
        cachePayloadOf(extraction),
        ipc,
      );
    } catch {
      // Caching is best effort; a full disk must not lose the extraction.
      warning ??= CACHE_WRITE_WARNING;
    }
  }

  return warning === undefined
    ? { extraction, fromCache: false }
    : { extraction, fromCache: false, warning };
}
