/**
 * The extraction cache (TASKS M8-02).
 *
 * A PDF is extracted once; `text.json` and `layout.json` beside it hold the
 * effective extraction so reopening never re-runs pdf.js (and, once OCR lands,
 * never re-recognises pages). Rust owns the files, the paths, and the cache key:
 * `sha256(extractorVersion + "\0" + sources.content_hash)`. This module owns the
 * payload shape, parses every response at the IPC boundary, and decides what a
 * cache problem means to the caller — always a miss, never a failed load.
 *
 * A hit needs both halves, both parse, their keys agree, and their key is the
 * expected one. Anything else is a whole miss; a stale entry is simply
 * overwritten by the next extraction.
 */

import { z } from 'zod';

import type { ExtractOptions } from './extract';
import type { PdfExtractor } from './extractor';
import {
  extractionResultSchema,
  pageTextSchema,
  paperLayoutSchema,
  type ExtractionResult,
} from './schema';
import { parseCommandResult, toCommandError } from '../contracts';
import { isTauriRuntime } from '../ipc';

/** Lowercase hexadecimal SHA-256, as Rust writes it. */
export const EXTRACT_HASH_PATTERN = /^[a-f0-9]{64}$/;

/**
 * Why a read returned no extraction; mirrors `MissReason` in
 * `src-tauri/src/commands/extraction.rs`.
 */
export const EXTRACTION_CACHE_MISS_REASONS = [
  'not-found',
  'version',
  'hash',
  'malformed',
  'too-large',
  'no-hash',
] as const;

export const extractionCacheMissReasonSchema = z.enum(EXTRACTION_CACHE_MISS_REASONS);

export type ExtractionCacheMissReason = z.infer<typeof extractionCacheMissReasonSchema>;

/**
 * The `text.json` payload: `ExtractionResult` minus `layout`. Written by this
 * module, read back through the same schema, and `payload` to Rust.
 */
export const cachedTextExtractionSchema = z.object({
  extractorVersion: z.string().min(1),
  docText: z.string(),
  pages: z.array(pageTextSchema),
  warnings: z.array(z.string()),
});

export type CachedTextExtraction = z.infer<typeof cachedTextExtractionSchema>;

/** The `layout.json` payload: the text-layer layout the anchor resolver draws on. */
export const cachedLayoutSchema = paperLayoutSchema;

export type CachedLayout = z.infer<typeof cachedLayoutSchema>;

/** Both halves of the cache, as one object the writer hands to the IPC seam. */
export interface CachedExtractionPayload {
  text: CachedTextExtraction;
  layout: CachedLayout;
}

/**
 * `extraction_cache_read` response; mirrors `ExtractionCacheRead` in
 * `src-tauri/src/commands/extraction.rs`. The payloads are parsed here, so a
 * tampered or stale-but-matching entry fails the hit rather than reaching the
 * reader as a half-trusted extraction.
 */
export const extractionCacheReadSchema = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('hit'),
    extractHash: z.string().regex(EXTRACT_HASH_PATTERN),
    text: cachedTextExtractionSchema,
    layout: cachedLayoutSchema,
  }),
  z.object({
    state: z.literal('miss'),
    reason: extractionCacheMissReasonSchema,
  }),
]);

export type ExtractionCacheRead = z.infer<typeof extractionCacheReadSchema>;

/** `extraction_cache_write` response; mirrors `ExtractionCacheWrite`. */
export const extractionCacheWriteResultSchema = z.object({
  extractHash: z.string().regex(EXTRACT_HASH_PATTERN),
});

export type ExtractionCacheWriteResult = z.infer<typeof extractionCacheWriteResultSchema>;

/**
 * The cache transport. Injected in tests and absent in a plain browser, where
 * there is no app data directory to cache into.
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
export const CACHE_READ_WARNING =
  'The stored extraction was unreadable and has been recomputed.';

/** Warning returned when the extraction could not be written. */
export const CACHE_WRITE_WARNING =
  'The extraction could not be cached; it will be recomputed next time.';

/**
 * The live Tauri transport. It calls the command directly instead of
 * `services/ipc.invoke`, whose response registry (`src/services/contracts.ts`)
 * does not yet list these two commands; the response is parsed here with the
 * schemas above, and errors normalise to `IpcError` exactly as `invoke` does.
 */
const tauriExtractionCacheIpc: ExtractionCacheIpc = {
  async read(sourceId, extractorVersion) {
    const { invoke } = await import('@tauri-apps/api/core');
    return invoke('extraction_cache_read', { sourceId, extractorVersion });
  },

  async write(input) {
    const { invoke } = await import('@tauri-apps/api/core');
    return invoke('extraction_cache_write', input);
  },
};

/** The cache for the current runtime: on disk in Tauri, disabled in a browser. */
export function defaultExtractionCacheIpc(): ExtractionCacheIpc | null {
  return isTauriRuntime() ? tauriExtractionCacheIpc : null;
}

async function invokeCommand<T>(
  schema: z.ZodType<T>,
  call: () => Promise<unknown>,
): Promise<T> {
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
  ipc: ExtractionCacheIpc = tauriExtractionCacheIpc,
): Promise<ExtractionCacheRead> {
  return invokeCommand(extractionCacheReadSchema, () =>
    ipc.read(sourceId, extractorVersion),
  );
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
  ipc: ExtractionCacheIpc = tauriExtractionCacheIpc,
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
   * Cache transport. Omitted: on disk in Tauri, disabled in a browser. `null`
   * disables it explicitly, for callers that must not touch the cache.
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
 * Loads one source's extraction: the cache when it is valid, otherwise the
 * extractor, whose result is then written back.
 *
 * A read failure, a miss, and a payload that no longer parses all end the same
 * way — extract and overwrite. A write failure still returns the extraction.
 */
export async function loadExtraction(
  input: LoadExtractionInput,
): Promise<LoadedExtraction> {
  const ipc = input.ipc === undefined ? defaultExtractionCacheIpc() : input.ipc;
  let warning: string | undefined;

  if (ipc !== null) {
    try {
      const read = await readExtractionCache(input.sourceId, input.extractor.version, ipc);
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
