/**
 * Cross-boundary contracts between the renderer and the Rust commands.
 *
 * Each Rust command serialises either its result or a `CommandError` as
 * `{ code, message, details? }` (see `src-tauri/src/error.rs`). Every response
 * is parsed with the matching zod schema here; nothing crosses `invoke` unparsed.
 */

import { z } from 'zod';
import { briefSchema } from '../lib/brief/schema';
import { cslItemSchema } from '../lib/csl/schema';
import { BOARD_EDGE_KINDS, BOARD_NODE_KINDS } from '../lib/db/types';
import { TAG_LIMIT, TAG_MAX_CHARS } from '../lib/tags';
import { isHttpsUrl } from './llm/openai-compatible';
import { pageTextSchema, paperLayoutSchema } from './pdf/schema';

/**
 * Error codes mirror `ErrorCode` in `src-tauri/src/error.rs` and the taxonomy
 * in `docs/ARCHITECTURE.md` section 11.
 */
export const COMMAND_ERROR_CODES = [
  'E_VALIDATION',
  'E_IO',
  'E_NOT_FOUND',
  'E_INTERNAL',
  'E_METADATA_UPSTREAM',
  'E_PDF_CORRUPT',
  'E_PDF_NO_TEXT',
  // Renderer-only: the extractor refuses a document over 1,000 pages (M6-12).
  // Rust never emits this code; it is listed so a parsed `CommandError` accepts it.
  'E_PDF_TOO_LARGE',
] as const;

export type CommandErrorCode = (typeof COMMAND_ERROR_CODES)[number];

export const commandErrorSchema = z.object({
  code: z.enum(COMMAND_ERROR_CODES),
  message: z.string().min(1),
  details: z.unknown().optional(),
});

export type CommandError = z.infer<typeof commandErrorSchema>;

/** `app_info` response; mirrors `AppInfo` in `src-tauri/src/commands/app.rs`. */
export const appInfoSchema = z.object({
  version: z.string().min(1),
  platform: z.string().min(1),
  dataDir: z.string().min(1),
});

export type AppInfo = z.infer<typeof appInfoSchema>;

/**
 * Source ids accepted by the file store and by `validate_segment` in
 * `src-tauri/src/store/paths.rs`: ASCII alphanumerics, `-`, `_`, 1-64 chars.
 * UUIDv7 ids fit; separators, dots and `..` do not.
 */
export const SAFE_STORE_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * `store_write` payload; mirrors the `id`/`bytes` arguments in
 * `src-tauri/src/commands/store.rs`. Tauri sends bytes as a JSON number array,
 * so `Uint8Array` is the renderer-side shape and `Vec<u8>` is the Rust one.
 */
export const storeWritePayloadSchema = z.object({
  id: z.string().regex(SAFE_STORE_ID),
  bytes: z.instanceof(Uint8Array),
});

export type StoreWritePayload = z.infer<typeof storeWritePayloadSchema>;

/** `store_write` response: the file path relative to the app data directory. */
export const storeWriteResultSchema = z.object({
  path: z.string().min(1),
});

export type StoreWriteResult = z.infer<typeof storeWriteResultSchema>;

/** `store_read` response: raw bytes serialised by Tauri as a number array. */
export const storeReadResultSchema = z
  .array(z.number().int().min(0).max(255))
  .transform((values) => Uint8Array.from(values));

/** `store_delete` response: the Rust command returns `()`, which arrives as `null`. */
export const storeDeleteResultSchema = z.null();

/**
 * Absolute paths accepted by `import_pdf`: a Windows drive or UNC path, or a
 * POSIX path. The Rust command repeats this check before touching disk.
 */
export const ABSOLUTE_PATH_PATTERN = /^(?:[A-Za-z]:[\\/]|\\\\|\/)/;

/** `import_pdf` payload; mirrors the `path` argument in `src-tauri/src/commands/import.rs`. */
export const importPdfPayloadSchema = z.object({
  path: z.string().min(1).regex(ABSOLUTE_PATH_PATTERN),
});

export type ImportPdfPayload = z.infer<typeof importPdfPayloadSchema>;

/**
 * `import_pdf` response. `duplicate` means the SHA-256 matched an existing
 * source, so nothing was copied or inserted. `warning` is present only on a
 * successful import with a non-fatal caveat; today that is an encrypted PDF
 * (`src-tauri/src/commands/import.rs`).
 */
export const importResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('imported'),
    sourceId: z.string().min(1),
    warning: z.enum(['encrypted']).optional(),
  }),
  z.object({ status: z.literal('duplicate'), sourceId: z.string().min(1) }),
]);

export type ImportResult = z.infer<typeof importResultSchema>;

/**
 * Longest URL the renderer sends to `import_url`.
 *
 * Pre-signed publisher asset URLs (ScienceDirect's
 * `pdf.sciencedirectassets.com` links, for example) carry a session token, a
 * signature and tracking parameters and routinely exceed 2 KiB; 8 KiB still
 * bounds the input, while Rust imposes no length limit of its own.
 */
export const MAX_IMPORT_URL_LENGTH = 8192;

/**
 * URL import contracts; mirror `UrlImportResult` in
 * `src-tauri/src/commands/import_queue.rs` and the resolver in
 * `src-tauri/src/metadata/url.rs`.
 *
 * `pdf` means the bytes went through the normal import pipeline; `status` says
 * whether they were new or already stored. `metadata-only` is a landing page
 * with citation tags but no PDF: a source row exists with no file. `duplicate`
 * is a landing-page DOI the library already holds; nothing was inserted.
 */
export const importUrlPayloadSchema = z.object({
  url: z
    .string()
    .trim()
    .min(1)
    .max(
      MAX_IMPORT_URL_LENGTH,
      'That link is too long to import (over 8,192 characters). Download the PDF and import the file instead.',
    )
    .refine((value) => isHttpsUrl(value), {
      message: 'Enter an https:// URL.',
    }),
});

export type ImportUrlPayload = z.infer<typeof importUrlPayloadSchema>;

export const URL_PDF_STATUSES = ['imported', 'duplicate'] as const;

export const urlPdfStatusSchema = z.enum(URL_PDF_STATUSES);

export type UrlPdfStatus = z.infer<typeof urlPdfStatusSchema>;

export const urlImportResultSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('pdf'),
    sourceId: z.string().min(1),
    status: urlPdfStatusSchema,
  }),
  z.object({
    kind: z.literal('metadata-only'),
    sourceId: z.string().min(1),
    csl: cslItemSchema,
  }),
  z.object({
    kind: z.literal('duplicate'),
    sourceId: z.string().min(1),
  }),
]);

export type UrlImportResult = z.infer<typeof urlImportResultSchema>;

/**
 * Low-text PDF diagnostics (TASKS M6-01); mirror `PdfDensity` and the
 * arguments of `pdf_density_check` in `src-tauri/src/commands/diagnostics.rs`.
 *
 * The renderer extracts text with pdf.js and sends the three counts it already
 * has; Rust owns the 100 chars/page threshold. `code` is `E_PDF_NO_TEXT` only
 * when `flagged` is true, matching the serialised Rust struct.
 */
export const pdfDensityCheckPayloadSchema = z
  .object({
    sourceId: z.string().trim().min(1),
    pages: z.number().int().min(0).max(100_000),
    textPages: z.number().int().min(0),
    totalChars: z.number().int().min(0),
  })
  .refine((value) => value.textPages <= value.pages, {
    message: 'The text-page count cannot exceed the page count.',
    path: ['textPages'],
  });

export type PdfDensityCheckPayload = z.infer<typeof pdfDensityCheckPayloadSchema>;

export const pdfDensitySchema = z.object({
  pages: z.number().int().min(0),
  textPages: z.number().int().min(0),
  totalChars: z.number().int().min(0),
  avgCharsPerPage: z.number().finite().min(0),
  flagged: z.boolean(),
  threshold: z.number().finite().positive(),
  code: z.literal('E_PDF_NO_TEXT').optional(),
});

export type PdfDensity = z.infer<typeof pdfDensitySchema>;

/**
 * Backup and restore contracts (TASKS M6-03); mirror `BackupInfo`,
 * `RestoreResult` and the arguments of the three commands in
 * `src-tauri/src/commands/backup.rs`.
 *
 * A backup is a plain directory (`researchspace.db` + `sources/` +
 * `backup.json`), not an archive; the standing deviation is recorded in
 * `docs/ARCHITECTURE.md` section 12.
 */
export const backupCreatePayloadSchema = z.object({
  destination: z.string().trim().min(1).max(4096).regex(ABSOLUTE_PATH_PATTERN),
});

export type BackupCreatePayload = z.infer<typeof backupCreatePayloadSchema>;

export const backupRestorePayloadSchema = z.object({
  path: z.string().trim().min(1).max(4096).regex(ABSOLUTE_PATH_PATTERN),
});

export type BackupRestorePayload = z.infer<typeof backupRestorePayloadSchema>;

export const backupInfoSchema = z.object({
  path: z.string().min(1),
  createdAt: z.string().min(1),
  bytes: z.number().int().min(0),
  sources: z.number().int().min(0),
});

export type BackupInfo = z.infer<typeof backupInfoSchema>;

/** `backup_list` response: `researchspace-backup-*` folders, newest first. */
export const backupListResultSchema = z.array(backupInfoSchema);

/** `backup_restore` response; `preRestorePath` names the kept safety copy. */
export const restoreResultSchema = z.object({
  restoredFrom: z.string().min(1),
  preRestorePath: z.string().min(1),
  schemaVersion: z.number().int().min(0),
  sources: z.number().int().min(0),
});

export type RestoreResult = z.infer<typeof restoreResultSchema>;

/**
 * `backup_list_in` payload; mirrors the `folder` argument in
 * `src-tauri/src/commands/backup.rs`. The folder must be absolute; Rust also
 * checks that it exists and is a directory.
 */
export const backupListInPayloadSchema = z.object({
  folder: z.string().trim().min(1).max(4096).regex(ABSOLUTE_PATH_PATTERN),
});

export type BackupListInPayload = z.infer<typeof backupListInPayloadSchema>;

/** `backup_list_in` response: the same entry list as `backup_list`. */
export const backupListInResultSchema = backupListResultSchema;

/**
 * `backup_restore_from` payload. `name` is one folder segment directly inside
 * `folder`: the safe-id rule refuses separators, `..` and absolute paths, and
 * Rust repeats the check before resolving anything.
 */
export const backupRestoreFromPayloadSchema = z.object({
  folder: z.string().trim().min(1).max(4096).regex(ABSOLUTE_PATH_PATTERN),
  name: z.string().regex(SAFE_STORE_ID),
});

export type BackupRestoreFromPayload = z.infer<typeof backupRestoreFromPayloadSchema>;

/** `backup_restore_from` response: the same restore result as `backup_restore`. */
export const backupRestoreFromResultSchema = restoreResultSchema;

/**
 * `lookup_metadata` payload; mirrors the `doi`/`arxiv_id` arguments in
 * `src-tauri/src/commands/metadata.rs`. Exactly one non-empty identifier is
 * required. Empty strings are treated as absent, as they are in Rust.
 */
export const lookupMetadataPayloadSchema = z
  .object({
    doi: z.string().optional(),
    arxivId: z.string().optional(),
  })
  .refine(
    (value) =>
      Number(value.doi !== undefined && value.doi.trim() !== '') +
        Number(value.arxivId !== undefined && value.arxivId.trim() !== '') ===
      1,
    { message: 'Provide exactly one of doi or arxivId.' },
  );

export type LookupMetadataPayload = z.infer<typeof lookupMetadataPayloadSchema>;

/**
 * `lookup_metadata` response; mirrors `MetadataLookup` in
 * `src-tauri/src/metadata/mod.rs`. `csl` keeps the full CSL-JSON record, with
 * the three fields every metadata source must supply enforced here.
 */
export const lookupMetadataResultSchema = z.object({
  csl: z.looseObject({
    id: z.string().min(1),
    type: z.string().min(1),
    title: z.string().min(1),
  }),
  source: z.enum(['crossref', 'arxiv']),
});

export type LookupMetadataResult = z.infer<typeof lookupMetadataResultSchema>;

/**
 * `import_metadata` payload; mirrors the `csl`/`doi`/`arxiv_id` arguments in
 * `src-tauri/src/commands/metadata.rs`. Both identifiers are optional: the CSL
 * record carries the DOI when the lookup supplied one, and Rust validates the
 * shape of whichever is present before writing. The response is `import_pdf`'s
 * shape, so `importResultSchema` covers it.
 */
export const importMetadataPayloadSchema = z.object({
  csl: cslItemSchema,
  doi: z.string().trim().min(1).max(2048).optional(),
  arxivId: z.string().trim().min(1).max(2048).optional(),
});

export type ImportMetadataPayload = z.infer<typeof importMetadataPayloadSchema>;

/**
 * `update_source_metadata` payload; mirrors the `source_id`/`csl` arguments in
 * `src-tauri/src/commands/sources.rs`. The CSL record is validated here and
 * again in Rust before the one write that updates `csl_json` and its derived
 * columns.
 */
export const updateSourceMetadataPayloadSchema = z.object({
  sourceId: z.string().min(1),
  csl: cslItemSchema,
});

export type UpdateSourceMetadataPayload = z.infer<typeof updateSourceMetadataPayloadSchema>;

/**
 * One `sources` row after a metadata save; mirrors `SourceMetadataRow` in
 * `src-tauri/src/db/sources.rs`. `csl` is parsed JSON, not the stored string.
 */
export const sourceMetadataSchema = z.object({
  id: z.string().min(1),
  csl: cslItemSchema,
  citeKey: z.string().min(1),
  title: z.string(),
  authors: z.string(),
  year: z.number().int().nullable(),
  container: z.string().nullable(),
  doi: z.string().nullable(),
  url: z.string().nullable(),
  metadataIncomplete: z.boolean(),
  updatedAt: z.string().min(1),
});

export type SourceMetadata = z.infer<typeof sourceMetadataSchema>;

/** `update_source_metadata` response: `{ source }` around the updated row. */
export const updateSourceMetadataResultSchema = z.object({
  source: sourceMetadataSchema,
});

export type UpdateSourceMetadataResult = z.infer<typeof updateSourceMetadataResultSchema>;

/**
 * Reading-status contracts; mirror `ReadingStatus` and `SourceListRow` in
 * `src-tauri/src/db/sources_list.rs` and the arguments of `sources_list` /
 * `source_reading_status_set` in `src-tauri/src/commands/sources.rs`.
 *
 * The rank order is `unread < skimming < read` and a write never downgrades,
 * matching `src/lib/readingStatus.ts` and UX section 14.
 */
export const READING_STATUSES = ['unread', 'skimming', 'read'] as const;

export const readingStatusSchema = z.enum(READING_STATUSES);

export type ReadingStatus = z.infer<typeof readingStatusSchema>;

export const LIBRARY_SORTS = ['added', 'year', 'title', 'lastRead'] as const;

export const librarySortSchema = z.enum(LIBRARY_SORTS);

export type LibrarySort = z.infer<typeof librarySortSchema>;

export const LIBRARY_SORT_ORDERS = ['asc', 'desc'] as const;

export const librarySortOrderSchema = z.enum(LIBRARY_SORT_ORDERS);

export type LibrarySortOrder = z.infer<typeof librarySortOrderSchema>;

/**
 * `sources_list` payload. Every filter is optional and they compose; an absent
 * filter means "all". `projectId` narrows the list to a project's members; an
 * unknown id yields an empty list, not an error. Defaults match the library's
 * initial view (newest first).
 */
export const sourcesListPayloadSchema = z.object({
  sort: librarySortSchema.default('added'),
  order: librarySortOrderSchema.default('desc'),
  readingStatus: readingStatusSchema.optional(),
  tag: z.string().trim().min(1).optional(),
  projectId: z.string().trim().min(1).optional(),
});

export type SourcesListPayload = z.infer<typeof sourcesListPayloadSchema>;

/** One derived row of the library list. `authors` is the `; `-joined text. */
export const sourceListRowSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  authors: z.string(),
  year: z.number().int().nullable(),
  container: z.string().nullable(),
  // Stored values for display (the board's summary and origin line), never for search.
  abstract: z.string().nullable(),
  url: z.string().nullable(),
  readingStatus: readingStatusSchema,
  citeKey: z.string().min(1),
  tags: z.array(z.string().min(1)),
  metadataIncomplete: z.boolean(),
  addedAt: z.string().min(1),
  /** When the reader last opened the paper; null means never read. */
  lastReadAt: z.string().nullable(),
});

export type SourceListRow = z.infer<typeof sourceListRowSchema>;

/** `sources_list` response. */
export const sourceListResultSchema = z.object({ rows: z.array(sourceListRowSchema) });

export type SourceListResult = z.infer<typeof sourceListResultSchema>;

/** `source_reading_status_set` payload. */
export const sourceReadingStatusSetPayloadSchema = z.object({
  sourceId: z.string().trim().min(1),
  status: readingStatusSchema,
  /**
   * `true` writes the requested status in either direction; absent or `false`
   * keeps the automatic rule, which never downgrades.
   */
  manual: z.boolean().optional(),
});

export type SourceReadingStatusSetPayload = z.infer<typeof sourceReadingStatusSetPayloadSchema>;

/** `source_delete` payload. */
export const sourceDeletePayloadSchema = z.object({
  sourceId: z.string().trim().min(1),
});

export type SourceDeletePayload = z.infer<typeof sourceDeletePayloadSchema>;

/** `source_delete` response: the id that was soft-deleted. */
export const sourceDeleteResultSchema = z.object({ sourceId: z.string().min(1) });

export type SourceDeleteResult = z.infer<typeof sourceDeleteResultSchema>;

/**
 * Purge contracts; mirror `DeletedSummary`, `PurgeFailure` and `PurgeResult` in
 * `src-tauri/src/commands/maintenance.rs`.
 *
 * `source_delete` is soft, so the row and its `sources/<id>/` tree stay until
 * the user purges them from Settings -> Storage. A purge is a command, not a
 * job, because v1 has no runner (ADR-014).
 */
export const maintenanceDeletedSummarySchema = z.object({
  sources: z.number().int().min(0),
  bytes: z.number().int().min(0),
});

export type DeletedSummary = z.infer<typeof maintenanceDeletedSummarySchema>;

/** One id a purge could not finish, with the failure to show beside it. */
export const purgeFailureSchema = z.object({
  sourceId: z.string().min(1),
  message: z.string().min(1),
});

export type PurgeFailure = z.infer<typeof purgeFailureSchema>;

/** `maintenance_purge` response: what went, how much, and which ids failed. */
export const maintenancePurgeResultSchema = z.object({
  purged: z.number().int().min(0),
  bytesFreed: z.number().int().min(0),
  failed: z.array(purgeFailureSchema),
});

export type PurgeResult = z.infer<typeof maintenancePurgeResultSchema>;

/** One source's status after a write. */
export const sourceReadingStatusSchema = z.object({
  sourceId: z.string().min(1),
  readingStatus: readingStatusSchema,
  updatedAt: z.string().min(1),
});

export type SourceReadingStatus = z.infer<typeof sourceReadingStatusSchema>;

/** `source_reading_status_set` response: the stored row in `{ source }`. */
export const sourceReadingStatusResultSchema = z.object({ source: sourceReadingStatusSchema });

export type SourceReadingStatusResult = z.infer<typeof sourceReadingStatusResultSchema>;

/**
 * `source_last_read_set` payload; mirrors the `id` argument of the command in
 * `src-tauri/src/commands/sources.rs`. The id is trimmed before it crosses IPC,
 * so a whitespace-only id never reaches Rust.
 */
export const sourceLastReadSetPayloadSchema = z.object({
  id: z.string().trim().min(1),
});

export type SourceLastReadSetPayload = z.infer<typeof sourceLastReadSetPayloadSchema>;

/** `source_last_read_set` response: the id and the UTC timestamp written. */
export const sourceLastReadSetResultSchema = z.object({
  id: z.string().min(1),
  lastReadAt: z.string().min(1),
});

export type SourceLastReadSetResult = z.infer<typeof sourceLastReadSetResultSchema>;

/**
 * `source_pdf_read` payload; mirrors the `source_id` argument in
 * `src-tauri/src/commands/sources.rs`. The Rust side repeats the id rules of
 * `store::paths` before any disk access.
 */
export const sourcePdfReadPayloadSchema = z.object({
  sourceId: z.string().trim().min(1),
});

export type SourcePdfReadPayload = z.infer<typeof sourcePdfReadPayloadSchema>;

/**
 * `source_pdf_read` response: one stored PDF as base64 plus its recorded hash.
 *
 * The bytes travel as text because `invoke` parses every response as JSON; a
 * raw byte array would have to be a number array and is larger and slower.
 * `sha256` is the lowercase digest recorded at import, and `bytes` is the
 * decoded length the caller verifies before handing the buffer to pdf.js.
 */
export const sourcePdfReadResultSchema = z.object({
  bytesBase64: z.string(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.number().int().positive(),
});

export type SourcePdfReadResult = z.infer<typeof sourcePdfReadResultSchema>;

/**
 * Extraction cache contracts (TASKS M8-02); mirror `ExtractionCacheRead`,
 * `ExtractionCacheWrite` and `MissReason` in
 * `src-tauri/src/commands/extraction.rs`.
 *
 * A hit carries both stored halves, so a tampered or stale-but-matching entry
 * fails the hit here rather than reaching the reader as a half-trusted
 * extraction. Rust owns the key: `sha256(extractorVersion + "\0" + hash)`, and
 * it writes the two opaque JSON blobs; their shape is this file's business.
 */
export const EXTRACT_HASH_PATTERN = /^[a-f0-9]{64}$/;

/** Why a read returned no extraction; `no-hash` is a source with no content hash. */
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

/** The `text.json` half of an entry: `ExtractionResult` minus `layout`. */
export const cachedTextExtractionSchema = z.object({
  extractorVersion: z.string().min(1),
  docText: z.string(),
  pages: z.array(pageTextSchema),
  warnings: z.array(z.string()),
});

export type CachedTextExtraction = z.infer<typeof cachedTextExtractionSchema>;

/** The `layout.json` half: the text-layer layout the anchor resolver draws on. */
export const cachedLayoutSchema = paperLayoutSchema;

export type CachedLayout = z.infer<typeof cachedLayoutSchema>;

/** `extraction_cache_read` response: one hit with both halves, or a miss reason. */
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

/** `extraction_cache_write` response: the cache key Rust computed and stored. */
export const extractionCacheWriteResultSchema = z.object({
  extractHash: z.string().regex(EXTRACT_HASH_PATTERN),
});

export type ExtractionCacheWriteResult = z.infer<typeof extractionCacheWriteResultSchema>;

/**
 * Search contracts; mirror `SearchHit` in `src-tauri/src/db/search.rs` and the
 * `search_all` command. `score` is `bm25`: lower is more relevant. `projectId`
 * scopes the hits: paper hits must be members, and a note hit is either unfiled
 * or filed under the same project.
 */
export const SEARCH_KINDS = ['source', 'note'] as const;

export const searchAllPayloadSchema = z.object({
  query: z.string(),
  limit: z.number().int().min(1).max(50).optional(),
  projectId: z.string().trim().min(1).optional(),
});

export type SearchAllPayload = z.infer<typeof searchAllPayloadSchema>;

export const searchHitSchema = z.object({
  kind: z.enum(SEARCH_KINDS),
  id: z.string().min(1),
  title: z.string(),
  snippet: z.string(),
  score: z.number().finite(),
});

export type SearchHit = z.infer<typeof searchHitSchema>;

/**
 * `search_all` response. `hasIndexedBody` is absent from older fixtures and
 * the browser fallback; `false` means no live paper has an indexed text body.
 */
export const searchResultSchema = z.object({
  results: z.array(searchHitSchema),
  hasIndexedBody: z.boolean().optional(),
});

export type SearchResult = z.infer<typeof searchResultSchema>;

/**
 * Body-index contracts; mirror `source_fts_body_set` and
 * `sources_fts_backfill` in `src-tauri/src/commands/search.rs`. One capped
 * paper text is stored under `sources/<id>/search-body.txt` and copied into
 * `source_fts.body`; the cap is enforced in Rust, not duplicated here because a
 * zod `max` would load-check 8 MiB of text at the boundary.
 */
export const sourceBodySetPayloadSchema = z.object({
  sourceId: z.string().trim().min(1),
  text: z.string(),
});

export type SourceBodySetPayload = z.infer<typeof sourceBodySetPayloadSchema>;

export const sourceBodySetResultSchema = z.object({
  bytes: z.number().int().nonnegative(),
});

export type SourceBodySetResult = z.infer<typeof sourceBodySetResultSchema>;

/** `sources_fts_backfill` response; every live source lands in one bucket. */
export const sourcesBackfillResultSchema = z.object({
  updated: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
});

export type SourcesBackfillResult = z.infer<typeof sourcesBackfillResultSchema>;

/**
 * Duplicate and merge contracts; mirror `DuplicateStatus`, `MergeError`, and
 * the commands in `src-tauri/src/commands/merge.rs`.
 *
 * `same-hash` means the bytes are already a source; `same-doi` means a
 * different file describes an existing paper and can be linked as its second
 * file. `existingSourceId` is null exactly when nothing matched.
 */
export const DUPLICATE_KINDS = ['none', 'same-hash', 'same-doi'] as const;

export const duplicateStatusPayloadSchema = z
  .object({
    contentHash: z.string().trim().min(1).optional(),
    doi: z.string().trim().min(1).optional(),
  })
  .refine((value) => value.contentHash !== undefined || value.doi !== undefined, {
    message: 'Provide a file hash or a DOI to check for duplicates.',
  });

export type DuplicateStatusPayload = z.infer<typeof duplicateStatusPayloadSchema>;

export const duplicateStatusSchema = z
  .object({
    kind: z.enum(DUPLICATE_KINDS),
    existingSourceId: z.string().min(1).nullable(),
  })
  .refine((status) => (status.kind === 'none') === (status.existingSourceId === null), {
    message: 'existingSourceId is null exactly when the kind is none.',
  });

export type DuplicateStatus = z.infer<typeof duplicateStatusSchema>;

/** `merge_duplicate` payload. Ids may be equal: that merge is a no-op. */
export const mergeDuplicatePayloadSchema = z.object({
  keepId: z.string().trim().min(1),
  absorbId: z.string().trim().min(1),
});

export type MergeDuplicatePayload = z.infer<typeof mergeDuplicatePayloadSchema>;

/** `merge_duplicate` response: the kept row wrapped in `{ source }`. */
export const mergeDuplicateResultSchema = z.object({
  source: sourceMetadataSchema,
});

export type MergeDuplicateResult = z.infer<typeof mergeDuplicateResultSchema>;

/** `link_source_file` payload; the path rules match `import_pdf`. */
export const linkSourceFilePayloadSchema = z.object({
  sourceId: z.string().trim().min(1),
  path: z.string().min(1).regex(ABSOLUTE_PATH_PATTERN),
});

export type LinkSourceFilePayload = z.infer<typeof linkSourceFilePayloadSchema>;

/** `link_source_file` response; `linked` is false for an already-linked file. */
export const linkSourceFileResultSchema = z.object({
  sourceId: z.string().min(1),
  linked: z.boolean(),
});

export type LinkSourceFileResult = z.infer<typeof linkSourceFileResultSchema>;

/**
 * `source_duplicates_scan` contracts; mirror `DuplicateScanRow` and
 * `SourceDuplicatesScanResult` in `src-tauri/src/commands/duplicates.rs`.
 *
 * One row per live source. `doi` is the derived column with the CSL `DOI` as the
 * fallback, in the stored spelling; `contentHash` is the preferred stored file's
 * SHA-256, or null for a metadata-only source. Grouping is pure and lives in
 * `src/services/duplicates.ts`.
 */
export const sourceDuplicateRowSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  doi: z.string().nullable(),
  contentHash: z.string().nullable(),
});

export type SourceDuplicateRow = z.infer<typeof sourceDuplicateRowSchema>;

/** `source_duplicates_scan` response. */
export const sourceDuplicatesScanResultSchema = z.object({
  rows: z.array(sourceDuplicateRowSchema),
});

export type SourceDuplicatesScanResult = z.infer<typeof sourceDuplicatesScanResultSchema>;

/** `duplicate_status` payload. */
export type DuplicateCheck = DuplicateStatusPayload;

/**
 * Notes contracts; mirror `NoteRow` in `src-tauri/src/db/notes.rs` and the
 * argument checks in `src-tauri/src/commands/notes.rs`.
 *
 * `body` is Markdown source, not rendered HTML: the preview is produced by the
 * pure renderer in `src/lib/markdown.ts`. `title` is nullable because the
 * renderer derives it from the first heading until the user types one.
 *
 * The delete pair exists so the 5 s undo in the notes screen can defer the
 * actual soft delete instead of dropping the row immediately.
 */

/** Longest accepted title; mirrors `NOTE_TITLE_MAX_LENGTH` in Rust. */
export const NOTE_TITLE_MAX_LENGTH = 500;

/** Longest accepted body; mirrors `NOTE_BODY_MAX_LENGTH` in Rust. */
export const NOTE_BODY_MAX_LENGTH = 1_000_000;

export const noteSchema = z.object({
  id: z.string().min(1),
  title: z.string().max(NOTE_TITLE_MAX_LENGTH).nullable(),
  body: z.string().max(NOTE_BODY_MAX_LENGTH),
  updatedAt: z.string().min(1),
});

export type NoteRecord = z.infer<typeof noteSchema>;

/** `notes_list` response, most recently updated first. */
export const notesListResultSchema = z.object({ notes: z.array(noteSchema) });

export type NotesListResult = z.infer<typeof notesListResultSchema>;

/**
 * `notes_list` payload. `projectId` scopes the list: unfiled notes appear under
 * every project, and a set project adds only the notes filed under it.
 */
export const notesListPayloadSchema = z.object({
  projectId: z.string().trim().min(1).optional(),
});

export type NotesListPayload = z.infer<typeof notesListPayloadSchema>;

/** `notes_get` payload. */
export const notesGetPayloadSchema = z.object({ id: z.string().trim().min(1) });

export type NotesGetPayload = z.infer<typeof notesGetPayloadSchema>;

/** `notes_get` response. */
export const notesGetResultSchema = z.object({ note: noteSchema });

export type NotesGetResult = z.infer<typeof notesGetResultSchema>;

/** `notes_create` payload; omitted fields start empty. `projectId` files the new note. */
export const notesCreatePayloadSchema = z.object({
  title: z.string().max(NOTE_TITLE_MAX_LENGTH).optional(),
  body: z.string().max(NOTE_BODY_MAX_LENGTH).optional(),
  projectId: z.string().trim().min(1).optional(),
});

export type NotesCreatePayload = z.infer<typeof notesCreatePayloadSchema>;

/** `notes_create` response. */
export const notesCreateResultSchema = z.object({ note: noteSchema });

export type NotesCreateResult = z.infer<typeof notesCreateResultSchema>;

/** `notes_update` payload: the whole editable state, so saves are idempotent. */
export const notesUpdatePayloadSchema = z.object({
  id: z.string().trim().min(1),
  title: z.string().max(NOTE_TITLE_MAX_LENGTH).nullable(),
  body: z.string().max(NOTE_BODY_MAX_LENGTH),
});

export type NotesUpdatePayload = z.infer<typeof notesUpdatePayloadSchema>;

/** `notes_update` response. */
export const notesUpdateResultSchema = z.object({ note: noteSchema });

export type NotesUpdateResult = z.infer<typeof notesUpdateResultSchema>;

/** `notes_delete` payload. */
export const notesDeletePayloadSchema = z.object({ id: z.string().trim().min(1) });

export type NotesDeletePayload = z.infer<typeof notesDeletePayloadSchema>;

/** `notes_delete` response: the id that was soft-deleted. */
export const notesDeleteResultSchema = z.object({ id: z.string().min(1) });

export type NotesDeleteResult = z.infer<typeof notesDeleteResultSchema>;

/**
 * Annotation contracts (TASKS M3-01, M3-02); mirror `AnnotationRow` and
 * `AnchorRow` in `src-tauri/src/db/{annotations,anchors}.rs` and the argument
 * checks in `src-tauri/src/commands/annotations.rs`.
 *
 * The annotation owns its rendered rectangles (the user-selected truth) and the
 * anchor owns the quote, page and method. `anchor` is null only for a row whose
 * anchor was removed; `isOrphanedAnnotation` in
 * `src/features/reader/annotationModel.ts` also flags an `orphan` method or an
 * anchor with no rects.
 */

export const ANNOTATION_COLORS = ['yellow', 'green', 'blue', 'pink', 'purple'] as const;

export const annotationColorSchema = z.enum(ANNOTATION_COLORS);

export type AnnotationColor = z.infer<typeof annotationColorSchema>;

export const ANNOTATION_KINDS = ['highlight', 'underline', 'strike', 'note'] as const;

export const annotationKindSchema = z.enum(ANNOTATION_KINDS);

export type AnnotationKind = z.infer<typeof annotationKindSchema>;

export const ANCHOR_METHODS = ['exact', 'fuzzy', 'context', 'orphan'] as const;

export const anchorMethodSchema = z.enum(ANCHOR_METHODS);

export type AnchorMethodRecord = z.infer<typeof anchorMethodSchema>;

export const ANCHOR_OWNER_KINDS = ['brief_claim', 'note_ref', 'annotation'] as const;

export const anchorOwnerKindSchema = z.enum(ANCHOR_OWNER_KINDS);

export type AnchorOwnerKind = z.infer<typeof anchorOwnerKindSchema>;

/** Longest accepted annotation quote; mirrors the DDL CHECK on `anchors.quote`. */
export const ANNOTATION_QUOTE_MAX_LENGTH = 500;

/** Longest accepted annotation body; mirrors `ANNOTATION_BODY_MAX_LENGTH` in Rust. */
export const ANNOTATION_BODY_MAX_LENGTH = 10_000;

/** Hard cap on rectangles per anchor; mirrors `ANCHOR_RECTS_MAX` in Rust. */
export const ANCHOR_RECTS_MAX = 2_000;

export const anchorRectSchema = z.object({
  page: z.number().int().min(1),
  x: z.number().finite(),
  y: z.number().finite(),
  w: z.number().finite().nonnegative(),
  h: z.number().finite().nonnegative(),
});

export type AnchorRectRecord = z.infer<typeof anchorRectSchema>;

/** One stored anchor, parsed from `rects_json` by Rust. */
export const anchorRecordSchema = z.object({
  id: z.string().min(1),
  sourceId: z.string().min(1),
  sectionId: z.string().min(1).nullable(),
  ownerKind: anchorOwnerKindSchema,
  ownerId: z.string().min(1),
  quoteIndex: z.number().int().min(0),
  quote: z.string().max(ANNOTATION_QUOTE_MAX_LENGTH),
  page: z.number().int().min(1).nullable(),
  rects: z.array(anchorRectSchema),
  prefix: z.string(),
  suffix: z.string(),
  charStart: z.number().int().min(0).nullable(),
  charEnd: z.number().int().min(0).nullable(),
  method: anchorMethodSchema,
  confidence: z.number().finite().min(0).max(1),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  orphanedAt: z.string().min(1).nullable(),
});

export type AnchorRecord = z.infer<typeof anchorRecordSchema>;

/**
 * The geometry a resolved selection must carry. An orphan has no page and no
 * rects, so it can never be created from a selection; only the resolver's three
 * locating methods are accepted here.
 */
const anchorGeometrySchema = z.object({
  quote: z.string().trim().min(1).max(ANNOTATION_QUOTE_MAX_LENGTH),
  prefix: z.string().max(400),
  suffix: z.string().max(400),
  page: z.number().int().min(1),
  rects: z.array(anchorRectSchema).max(ANCHOR_RECTS_MAX),
  method: z.enum(['exact', 'fuzzy', 'context']),
  confidence: z.number().finite().min(0).max(1),
  charStart: z.number().int().min(0),
  charEnd: z.number().int().min(0),
});

const nonEmptyRange = {
  message: 'The anchor range must be non-empty.',
  path: ['charEnd'],
};

/** Anchor payload for `annotation_create`: the resolved quote plus its rects. */
export const anchorSelectionSchema = anchorGeometrySchema.refine(
  (anchor) => anchor.charEnd > anchor.charStart,
  nonEmptyRange,
);

export type AnchorSelection = z.infer<typeof anchorSelectionSchema>;

/**
 * Anchor payload for `passage_ref_save`; mirrors `PassageAnchorInput` in
 * `src-tauri/src/commands/note_refs.rs`. The quote and its prefix/suffix travel
 * as the passage's own arguments, so only the resolved geometry is repeated.
 */
export const passageAnchorSchema = anchorGeometrySchema
  .pick({
    page: true,
    rects: true,
    method: true,
    confidence: true,
    charStart: true,
    charEnd: true,
  })
  .refine((anchor) => anchor.charEnd > anchor.charStart, nonEmptyRange);

export type PassageAnchor = z.infer<typeof passageAnchorSchema>;

export const annotationRecordSchema = z.object({
  id: z.string().min(1),
  sourceId: z.string().min(1),
  anchorId: z.string().min(1).nullable(),
  kind: annotationKindSchema,
  color: annotationColorSchema,
  page: z.number().int().min(1),
  rects: z.array(anchorRectSchema),
  bodyMd: z.string().max(ANNOTATION_BODY_MAX_LENGTH).nullable(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  anchor: anchorRecordSchema.nullable(),
});

export type AnnotationRecord = z.infer<typeof annotationRecordSchema>;

/** `annotations_list` payload. */
export const annotationsListPayloadSchema = z.object({
  sourceId: z.string().trim().min(1),
});

export type AnnotationsListPayload = z.infer<typeof annotationsListPayloadSchema>;

/** `annotations_list` response, ordered by page then position. */
export const annotationsListResultSchema = z.object({
  annotations: z.array(annotationRecordSchema),
});

export type AnnotationsListResult = z.infer<typeof annotationsListResultSchema>;

/** `annotation_create` payload: one resolved anchor plus the highlight style. */
export const annotationCreatePayloadSchema = z.object({
  sourceId: z.string().trim().min(1),
  anchor: anchorSelectionSchema,
  kind: annotationKindSchema,
  color: annotationColorSchema,
  body: z.string().max(ANNOTATION_BODY_MAX_LENGTH).optional(),
});

export type AnnotationCreatePayload = z.infer<typeof annotationCreatePayloadSchema>;

/** `annotation_create` / `annotation_update` response. */
export const annotationResultSchema = z.object({ annotation: annotationRecordSchema });

export type AnnotationResult = z.infer<typeof annotationResultSchema>;

/** `annotation_update` payload: omitted fields keep their stored value. */
export const annotationUpdatePayloadSchema = z.object({
  id: z.string().trim().min(1),
  color: annotationColorSchema.optional(),
  body: z.string().max(ANNOTATION_BODY_MAX_LENGTH).optional(),
});

export type AnnotationUpdatePayload = z.infer<typeof annotationUpdatePayloadSchema>;

/**
 * The geometry a re-extraction re-found for one annotation anchor; mirrors
 * `ReanchorGeometry` in `src-tauri/src/commands/annotations.rs`.
 *
 * `annotation_update` only edits the colour and body, so moving a highlight
 * needs its own command. Only the two re-anchoring methods are accepted here:
 * `fuzzy` belongs to first resolution and an orphan is sent as a null anchor.
 */
export const annotationReanchorGeometrySchema = z
  .object({
    page: z.number().int().min(1),
    rects: z.array(anchorRectSchema).max(ANCHOR_RECTS_MAX),
    charStart: z.number().int().min(0),
    charEnd: z.number().int().min(0),
    prefix: z.string().max(400),
    suffix: z.string().max(400),
    method: z.enum(['exact', 'context']),
    confidence: z.number().finite().min(0).max(1),
  })
  .refine((anchor) => anchor.charEnd > anchor.charStart, nonEmptyRange);

export type AnnotationReanchorGeometry = z.infer<typeof annotationReanchorGeometrySchema>;

/**
 * `annotation_reanchor` payload. `anchor: null` marks the annotation's anchor an
 * orphan (`method = 'orphan'`, no page, no rects) while the annotation keeps its
 * last known page and rects so "Locate manually" starts from that spot.
 */
export const annotationReanchorPayloadSchema = z.object({
  id: z.string().trim().min(1),
  anchor: annotationReanchorGeometrySchema.nullable(),
});

export type AnnotationReanchorPayload = z.infer<typeof annotationReanchorPayloadSchema>;

/** `annotation_delete` payload; the delete is hard, the UI defers it for undo. */
export const annotationDeletePayloadSchema = z.object({ id: z.string().trim().min(1) });

export type AnnotationDeletePayload = z.infer<typeof annotationDeletePayloadSchema>;

/** `annotation_delete` response: the id that was removed. */
export const annotationDeleteResultSchema = z.object({ id: z.string().min(1) });

export type AnnotationDeleteResult = z.infer<typeof annotationDeleteResultSchema>;

/**
 * Note reference and backlink contracts (TASKS M3-05, M3-06, M3-08); mirror
 * `NoteRefRow` in `src-tauri/src/db/note_refs.rs`, `BacklinkRow` in
 * `src-tauri/src/db/backlinks.rs`, and the argument checks in
 * `src-tauri/src/commands/note_refs.rs`.
 *
 * `page` and `anchorId` are null while a passage is pending: a typed
 * `[@key, p. 12]` marker has no selected text, so nothing has resolved it to
 * rectangles yet. `quote` may be the locator as an honest fallback until
 * selected text exists. `anchor` is the full row the id points at, or null.
 */
export const NOTE_REF_QUOTE_MAX_LENGTH = 500;

export const noteRefRecordSchema = z.object({
  id: z.string().min(1),
  noteId: z.string().min(1),
  sourceId: z.string().min(1),
  citeKey: z.string().min(1),
  locator: z.string().min(1).nullable(),
  quote: z.string().nullable(),
  page: z.number().int().nullable(),
  anchorId: z.string().min(1).nullable(),
  createdAt: z.string().min(1),
  anchor: anchorRecordSchema.nullable(),
});

export type NoteRefRecord = z.infer<typeof noteRefRecordSchema>;

/** `note_refs_sync` payload; `citeKeys` is the known-key list the body parsed to. */
export const noteRefsSyncPayloadSchema = z.object({
  noteId: z.string().trim().min(1),
  body: z.string().max(NOTE_BODY_MAX_LENGTH),
  citeKeys: z.array(z.string().min(1)).max(10_000),
});

export type NoteRefsSyncPayload = z.infer<typeof noteRefsSyncPayloadSchema>;

/** `note_refs_list` / `note_refs_get` / `passage_ref_save` payloads. */
export const noteRefsListPayloadSchema = z.object({ noteId: z.string().trim().min(1) });

export type NoteRefsListPayload = z.infer<typeof noteRefsListPayloadSchema>;

export const noteRefsGetPayloadSchema = z.object({ id: z.string().trim().min(1) });

export type NoteRefsGetPayload = z.infer<typeof noteRefsGetPayloadSchema>;

/** `note_refs_sync` / `note_refs_list` response. */
export const noteRefsListResultSchema = z.object({ refs: z.array(noteRefRecordSchema) });

export type NoteRefsListResult = z.infer<typeof noteRefsListResultSchema>;

/** `note_refs_get` / `passage_ref_save` response. */
export const noteRefResultSchema = z.object({ noteRef: noteRefRecordSchema });

export type NoteRefResult = z.infer<typeof noteRefResultSchema>;

/**
 * `passage_ref_save` payload. `locator` is optional so a source-level passage
 * (no page yet) can still carry a quote; the picker normally sends both. An
 * `anchor` is the reader's resolved selection: Rust replaces the ref's single
 * anchor at `quote_index = 0` on every save that carries one.
 */
export const passageRefSavePayloadSchema = z.object({
  noteId: z.string().trim().min(1),
  sourceId: z.string().trim().min(1),
  quote: z.string().trim().min(1).max(NOTE_REF_QUOTE_MAX_LENGTH),
  locator: z.string().trim().max(200).nullable().optional(),
  prefix: z.string().max(400).optional(),
  suffix: z.string().max(400).optional(),
  anchor: passageAnchorSchema.optional(),
});

export type PassageRefSavePayload = z.infer<typeof passageRefSavePayloadSchema>;

/** `backlinks_for_source` payload. */
export const backlinksForSourcePayloadSchema = z.object({
  sourceId: z.string().trim().min(1),
});

export type BacklinksForSourcePayload = z.infer<typeof backlinksForSourcePayloadSchema>;

/** One note that references a source; mirrors `BacklinkRow` in Rust. */
export const backlinkRowSchema = z.object({
  noteId: z.string().min(1),
  noteTitle: z.string(),
  refCount: z.number().int().min(0),
  hasPassage: z.boolean(),
});

export type BacklinkRowRecord = z.infer<typeof backlinkRowSchema>;

/** `backlinks_for_source` response. */
export const backlinksForSourceResultSchema = z.object({
  backlinks: z.array(backlinkRowSchema),
});

export type BacklinksForSourceResult = z.infer<typeof backlinksForSourceResultSchema>;

/**
 * Tag contracts; mirror `SourceTagsRow` in `src-tauri/src/db/tags.rs` and the
 * argument checks in `src-tauri/src/commands/tags.rs`.
 *
 * Tags ride on the `sources` row (`tags_json`), so one `source_tags_set` call
 * both writes the list and returns the updated row; `source_tags_get` reads the
 * same row without touching it. The same rules are applied here and in Rust:
 * trim each tag, drop empties, dedupe case-insensitively, keep at most
 * `TAG_LIMIT`, and write no tag longer than `TAG_MAX_CHARS`. The read schema
 * deliberately has no length cap, so a library imported before the cap keeps
 * its longer tags readable.
 */

/**
 * Caps on tags per source and characters per tag; defined in `src/lib/tags.ts`
 * beside the rules and re-exported here so existing importers of the contracts
 * keep compiling.
 */
export { TAG_LIMIT, TAG_MAX_CHARS };

export const sourceTagsSetPayloadSchema = z.object({
  sourceId: z.string().trim().min(1),
  tags: z.array(z.string().max(TAG_MAX_CHARS)).max(TAG_LIMIT),
});

export type SourceTagsSetPayload = z.infer<typeof sourceTagsSetPayloadSchema>;

/** `source_tags_get` payload. */
export const sourceTagsGetPayloadSchema = z.object({
  sourceId: z.string().trim().min(1),
});

export type SourceTagsGetPayload = z.infer<typeof sourceTagsGetPayloadSchema>;

/** One source row's tags after a write. */
export const sourceTagsSchema = z.object({
  sourceId: z.string().min(1),
  tags: z.array(z.string().min(1)).max(TAG_LIMIT),
  updatedAt: z.string().min(1),
});

export type SourceTags = z.infer<typeof sourceTagsSchema>;

/** `source_tags_set` / `source_tags_get` response: the row wrapped in `{ source }`. */
export const sourceTagsResultSchema = z.object({ source: sourceTagsSchema });

export type SourceTagsResult = z.infer<typeof sourceTagsResultSchema>;

/**
 * Project contracts (TASKS M7-01); mirror `ProjectRow`, `ProjectMembership`,
 * `ProjectSourceRemoval` and the commands in
 * `src-tauri/src/{db,commands}/projects.rs`.
 *
 * A project scopes the library, notes and board without copying a paper:
 * membership is a join row, so one paper may sit in several projects.
 * `archivedAt` is set while the project is archived; the row, its memberships
 * and its scoped notes stay, and only the default switcher list hides it.
 * Deleting a project is not offered in v1.
 *
 * A NULL `project_id` on a note or board node means "visible in every project";
 * the list payloads below carry the optional scope.
 */

/** Longest accepted project name; mirrors `PROJECT_NAME_MAX_LENGTH` in Rust. */
export const PROJECT_NAME_MAX_LENGTH = 120;

const projectNameSchema = z.string().trim().min(1).max(PROJECT_NAME_MAX_LENGTH);

/** One project plus its live membership count. */
export const projectSchema = z.object({
  id: z.string().min(1),
  name: projectNameSchema,
  sourceCount: z.number().int().min(0),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  archivedAt: z.string().min(1).nullable(),
});

export type ProjectRecord = z.infer<typeof projectSchema>;

/** `projects_list` payload; archived projects are hidden unless asked for. */
export const projectsListPayloadSchema = z.object({
  includeArchived: z.boolean().optional(),
});

export type ProjectsListPayload = z.infer<typeof projectsListPayloadSchema>;

/** `projects_list` response, in case-insensitive name order. */
export const projectsListResultSchema = z.object({ projects: z.array(projectSchema) });

export type ProjectsListResult = z.infer<typeof projectsListResultSchema>;

/** `projects_create` payload. */
export const projectCreatePayloadSchema = z.object({ name: projectNameSchema });

export type ProjectCreatePayload = z.infer<typeof projectCreatePayloadSchema>;

/** `projects_rename` payload. */
export const projectRenamePayloadSchema = z.object({
  id: z.string().trim().min(1),
  name: projectNameSchema,
});

export type ProjectRenamePayload = z.infer<typeof projectRenamePayloadSchema>;

/** `projects_archive` / `projects_unarchive` payload. */
export const projectArchivePayloadSchema = z.object({
  id: z.string().trim().min(1),
});

export type ProjectArchivePayload = z.infer<typeof projectArchivePayloadSchema>;

/**
 * `projects_create` / `projects_rename` / `projects_archive` /
 * `projects_unarchive` response.
 */
export const projectResultSchema = z.object({ project: projectSchema });

export type ProjectResult = z.infer<typeof projectResultSchema>;

/** `project_sources_add` / `project_sources_remove` payload. */
export const projectSourcePayloadSchema = z.object({
  projectId: z.string().trim().min(1),
  sourceId: z.string().trim().min(1),
});

export type ProjectSourcePayload = z.infer<typeof projectSourcePayloadSchema>;

/**
 * `project_sources_add` response. `added` is false when the paper was already a
 * member, which the UI reports as "Already in project" instead of duplicating.
 */
export const projectMembershipSchema = z.object({
  projectId: z.string().min(1),
  sourceId: z.string().min(1),
  added: z.boolean(),
  sourceCount: z.number().int().min(0),
});

export type ProjectMembership = z.infer<typeof projectMembershipSchema>;

/** `project_sources_remove` response; an absent membership is `removed: false`. */
export const projectSourceRemovalSchema = z.object({
  projectId: z.string().min(1),
  sourceId: z.string().min(1),
  removed: z.boolean(),
  sourceCount: z.number().int().min(0),
});

export type ProjectSourceRemoval = z.infer<typeof projectSourceRemovalSchema>;

/** `project_sources_list` payload. */
export const projectSourcesListPayloadSchema = z.object({
  projectId: z.string().trim().min(1),
});

export type ProjectSourcesListPayload = z.infer<typeof projectSourcesListPayloadSchema>;

/** `project_sources_list` response: live source ids in the order they joined. */
export const projectSourcesResultSchema = z.object({
  projectId: z.string().min(1),
  sourceIds: z.array(z.string().min(1)),
});

export type ProjectSourcesResult = z.infer<typeof projectSourcesResultSchema>;

/**
 * Brief persistence contracts (TASKS M2-08/M2-09); mirror `BriefRecord`,
 * `ClaimAnchorRow` and the commands in `src-tauri/src/{db,commands}/briefs.rs`.
 *
 * `briefJson` is the serialised `Brief` body; Rust validates it as JSON and
 * stores it with the coverage and attempt counts in the `warnings_json` wrapper
 * documented in `db/briefs.rs` (the DDL has no `brief_json` column yet).
 * `brief_get` returns the latest stored brief, or the one matching the full
 * cache triple when `contentHash`, `promptVersion` and `model` are all given.
 */

/** Longest accepted serialised brief body; mirrors `BRIEF_JSON_MAX_LENGTH` in Rust. */
export const BRIEF_JSON_MAX_LENGTH = 5_000_000;

export const briefUsageSchema = z.object({
  inputTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
});

export type BriefUsageRecord = z.infer<typeof briefUsageSchema>;

export const coverageStatsSchema = z
  .object({
    resolvedClaims: z.number().int().min(0),
    totalClaims: z.number().int().min(0),
    coverage: z.number().finite().min(0).max(1),
    exactQuotes: z.number().int().min(0),
    fuzzyQuotes: z.number().int().min(0),
    orphanQuotes: z.number().int().min(0),
  })
  .refine((stats) => stats.resolvedClaims <= stats.totalClaims, {
    message: 'Resolved claims cannot exceed the total claim count.',
    path: ['resolvedClaims'],
  });

export type CoverageStatsRecord = z.infer<typeof coverageStatsSchema>;

/** One stored brief-claim anchor; mirrors `ClaimAnchorRow` in Rust. */
export const briefAnchorSchema = z.object({
  claimId: z.string().min(1),
  sectionId: z.string(),
  quoteIndex: z.number().int().min(0),
  quote: z.string().min(1).max(ANNOTATION_QUOTE_MAX_LENGTH),
  page: z.number().int().min(1).nullable(),
  rects: z.array(anchorRectSchema).max(ANCHOR_RECTS_MAX),
  prefix: z.string(),
  suffix: z.string(),
  charStart: z.number().int().min(0).nullable(),
  charEnd: z.number().int().min(0).nullable(),
  method: anchorMethodSchema,
  confidence: z.number().finite().min(0).max(1),
});

export type BriefAnchorRecord = z.infer<typeof briefAnchorSchema>;

/** One stored brief; mirrors `BriefRecord` in `src-tauri/src/db/briefs.rs`. */
export const briefRecordSchema = z.object({
  id: z.string().min(1),
  sourceId: z.string().min(1),
  contentHash: z.string().min(1),
  promptVersion: z.string().min(1),
  model: z.string().min(1),
  brief: briefSchema,
  anchors: z.array(briefAnchorSchema),
  coverage: coverageStatsSchema,
  usage: briefUsageSchema,
  attempts: z.number().int().min(1),
  createdAt: z.string().min(1),
});

export type BriefRecordData = z.infer<typeof briefRecordSchema>;

const briefCacheKeyShape = {
  contentHash: z.string().min(1),
  promptVersion: z.string().min(1),
  model: z.string().min(1),
} as const;

/** `brief_save` payload. */
export const briefSavePayloadSchema = z.object({
  sourceId: z.string().trim().min(1),
  ...briefCacheKeyShape,
  /** Provider id that produced the run; stored for usage attribution. */
  provider: z.string().trim().min(1).optional(),
  briefJson: z.string().trim().min(1).max(BRIEF_JSON_MAX_LENGTH),
  anchors: z.array(briefAnchorSchema).max(10_000),
  coverage: coverageStatsSchema,
  usage: briefUsageSchema,
  attempts: z.number().int().min(1),
  createdAt: z.string().min(1),
});

export type BriefSavePayload = z.infer<typeof briefSavePayloadSchema>;

/** `brief_get` payload: a full cache triple, or no key for the latest brief. */
export const briefGetPayloadSchema = z
  .object({
    sourceId: z.string().trim().min(1),
    contentHash: z.string().min(1).optional(),
    promptVersion: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
  })
  .refine(
    (value) => {
      const fields = [value.contentHash, value.promptVersion, value.model];
      return fields.every((field) => field !== undefined) || fields.every((f) => f === undefined);
    },
    { message: 'A cache lookup needs contentHash, promptVersion and model together.' },
  );

export type BriefGetPayload = z.infer<typeof briefGetPayloadSchema>;

/** `briefs_list` payload; no source id means every stored brief. */
export const briefsListPayloadSchema = z.object({
  sourceId: z.string().trim().min(1).optional(),
});

export type BriefsListPayload = z.infer<typeof briefsListPayloadSchema>;

/** `brief_save` response. */
export const briefResultSchema = z.object({ brief: briefRecordSchema });

export type BriefResult = z.infer<typeof briefResultSchema>;

/** `brief_get` response; `null` when nothing matches. */
export const briefGetResultSchema = z.object({ brief: briefRecordSchema.nullable() });

export type BriefGetResult = z.infer<typeof briefGetResultSchema>;

/** `briefs_list` response, newest first. */
export const briefsListResultSchema = z.object({ briefs: z.array(briefRecordSchema) });

export type BriefsListResult = z.infer<typeof briefsListResultSchema>;

/**
 * Export read/write contracts; mirror `CslSourceRow` and `ExportSaveResult` in
 * `src-tauri/src/commands/export.rs`.
 *
 * `sources_csl_list` returns one row per live source with the canonical stored
 * CSL record. `csl` is the stored JSON verbatim, or `{}` when the column was
 * null; the exporter keys the row by `citeKey` and renders whatever fields the
 * record carries. `export_save` writes a rendered file atomically to an
 * absolute path chosen in the native save dialog, with a 16 MiB UTF-8 cap.
 */
export const EXPORT_CONTENTS_MAX_BYTES = 16 * 1024 * 1024;

export const cslSourceRowSchema = z.object({
  sourceId: z.string().min(1),
  citeKey: z.string().min(1),
  csl: z.record(z.string(), z.unknown()),
});

export type CslSourceRow = z.infer<typeof cslSourceRowSchema>;

/** `sources_csl_list` response: the rows themselves, in repository order. */
export const cslSourceListResultSchema = z.array(cslSourceRowSchema);

export type CslSourceListResult = z.infer<typeof cslSourceListResultSchema>;

/** `sources_csl_list` payload; an absent id means every live source. */
export const sourcesCslListPayloadSchema = z.object({
  projectId: z.string().trim().min(1).optional(),
});

export type SourcesCslListPayload = z.infer<typeof sourcesCslListPayloadSchema>;

/** `export_save` payload; the path must be absolute and name a file. */
export const exportSavePayloadSchema = z.object({
  path: z.string().min(1).max(4096).regex(ABSOLUTE_PATH_PATTERN),
  contents: z.string(),
});

export type ExportSavePayload = z.infer<typeof exportSavePayloadSchema>;

/** `export_save` response: the absolute path written and its byte count. */
export const exportSaveResultSchema = z.object({
  path: z.string().min(1),
  bytes: z.number().int().min(0),
});

export type ExportSaveResult = z.infer<typeof exportSaveResultSchema>;

/**
 * `brief_usage_month` contracts; mirror `MonthUsage` and `ModelMonthUsage` in
 * `src-tauri/src/db/briefs.rs`.
 *
 * The aggregation covers the current UTC calendar month and groups stored
 * briefs by provider and model. `provider` is `null` for rows stored before the
 * briefs table recorded it. Rows with both token counters at zero are skipped,
 * so `calls` counts briefs that actually consumed tokens.
 */
export const modelMonthUsageSchema = z.object({
  provider: z.string().min(1).nullable(),
  model: z.string().min(1),
  calls: z.number().int().min(0),
  inputTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
});

export type ModelMonthUsageRecord = z.infer<typeof modelMonthUsageSchema>;

export const briefUsageMonthResultSchema = z.object({
  /** `YYYY-MM`, UTC. */
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  calls: z.number().int().min(0),
  inputTokens: z.number().int().min(0),
  outputTokens: z.number().int().min(0),
  models: z.array(modelMonthUsageSchema),
});

export type MonthUsage = z.infer<typeof briefUsageMonthResultSchema>;

/**
 * Board persistence contracts; mirror `BoardNodeRow`, `BoardEdgeRow`,
 * `BoardViewport` and the commands in `src-tauri/src/{db,commands}/board.rs`.
 *
 * The wire record is the full stored row: a nullable `refId`, `parent`, `title`,
 * `body` and `projectId` are how SQLite reports a column with no value. The
 * board service maps them to the optional fields of `BoardNode`.
 *
 * Ids are the renderer's own strings (a UUID or the browser fallback such as
 * `edge-…`), so they share the safe-id character set and length with
 * `src-tauri/src/commands/board.rs`.
 */
export const BOARD_ID_MAX_LENGTH = 128;
export const BOARD_TITLE_MAX_LENGTH = 500;
export const BOARD_BODY_MAX_LENGTH = 1_000_000;
export const BOARD_LABEL_MAX_LENGTH = 500;
export const BOARD_MIN_ZOOM = 0.25;
export const BOARD_MAX_ZOOM = 2;

export const boardIdSchema = z
  .string()
  .min(1)
  .max(BOARD_ID_MAX_LENGTH)
  .regex(/^[A-Za-z0-9_-]+$/);

export const boardNodeKindSchema = z.enum(BOARD_NODE_KINDS);

export type BoardNodeKindRecord = z.infer<typeof boardNodeKindSchema>;

export const boardEdgeKindSchema = z.enum(BOARD_EDGE_KINDS);

export type BoardEdgeKindRecord = z.infer<typeof boardEdgeKindSchema>;

/** One stored node as it crosses the IPC boundary. */
export const boardNodeRecordSchema = z.object({
  id: boardIdSchema,
  kind: boardNodeKindSchema,
  refId: boardIdSchema.nullable(),
  x: z.number().finite(),
  y: z.number().finite(),
  w: z.number().finite().min(120),
  h: z.number().finite().min(60),
  z: z.number().int(),
  collapsed: z.boolean(),
  parent: boardIdSchema.nullable(),
  title: z.string().max(BOARD_TITLE_MAX_LENGTH).nullable(),
  body: z.string().max(BOARD_BODY_MAX_LENGTH).nullable(),
  projectId: boardIdSchema.nullable(),
});

export type BoardNodeRecord = z.infer<typeof boardNodeRecordSchema>;

/** One node in an upsert payload; an absent frame size keeps the stored one. */
export const boardNodeInputSchema = z.object({
  id: boardIdSchema,
  kind: boardNodeKindSchema,
  refId: boardIdSchema.nullable().optional(),
  x: z.number().finite(),
  y: z.number().finite(),
  w: z.number().finite().min(120).optional(),
  h: z.number().finite().min(60).optional(),
  z: z.number().int(),
  collapsed: z.boolean(),
  parent: boardIdSchema.nullable().optional(),
  title: z.string().max(BOARD_TITLE_MAX_LENGTH).nullable().optional(),
  body: z.string().max(BOARD_BODY_MAX_LENGTH).nullable().optional(),
  projectId: boardIdSchema.nullable().optional(),
});

export type BoardNodeInputRecord = z.infer<typeof boardNodeInputSchema>;

/** One stored edge as it crosses the IPC boundary. */
export const boardEdgeRecordSchema = z.object({
  id: boardIdSchema,
  from: boardIdSchema,
  to: boardIdSchema,
  kind: boardEdgeKindSchema,
  label: z.string().max(BOARD_LABEL_MAX_LENGTH).nullable(),
});

export type BoardEdgeRecord = z.infer<typeof boardEdgeRecordSchema>;

/** One edge in an upsert payload. */
export const boardEdgeInputSchema = z.object({
  id: boardIdSchema,
  from: boardIdSchema,
  to: boardIdSchema,
  kind: boardEdgeKindSchema,
  label: z.string().max(BOARD_LABEL_MAX_LENGTH).nullable().optional(),
});

export type BoardEdgeInputRecord = z.infer<typeof boardEdgeInputSchema>;

/** The single board's pan/zoom. */
export const boardViewportSchema = z.object({
  x: z.number().finite(),
  y: z.number().finite(),
  zoom: z.number().finite().min(BOARD_MIN_ZOOM).max(BOARD_MAX_ZOOM),
});

export type BoardViewportRecord = z.infer<typeof boardViewportSchema>;

/** `board_state_get` response. */
export const boardStateGetResultSchema = z.object({
  nodes: z.array(boardNodeRecordSchema),
  edges: z.array(boardEdgeRecordSchema),
  viewport: boardViewportSchema.nullable(),
});

export type BoardStateGetResult = z.infer<typeof boardStateGetResultSchema>;

/** `board_nodes_upsert` payload and response. */
export const boardNodesUpsertPayloadSchema = z.object({
  nodes: z.array(boardNodeInputSchema).max(5_000),
});

export type BoardNodesUpsertPayload = z.infer<typeof boardNodesUpsertPayloadSchema>;

export const boardNodesUpsertResultSchema = z.object({
  nodes: z.array(boardNodeRecordSchema),
});

export type BoardNodesUpsertResult = z.infer<typeof boardNodesUpsertResultSchema>;

/** `board_node_delete` payload and response. */
export const boardDeletePayloadSchema = z.object({ id: boardIdSchema });

export type BoardDeletePayload = z.infer<typeof boardDeletePayloadSchema>;

export const boardDeleteResultSchema = z.object({
  id: boardIdSchema,
  removed: z.boolean(),
});

export type BoardDeleteResult = z.infer<typeof boardDeleteResultSchema>;

/** `board_edges_upsert` payload and response. */
export const boardEdgesUpsertPayloadSchema = z.object({
  edges: z.array(boardEdgeInputSchema).max(20_000),
});

export type BoardEdgesUpsertPayload = z.infer<typeof boardEdgesUpsertPayloadSchema>;

export const boardEdgesUpsertResultSchema = z.object({
  edges: z.array(boardEdgeRecordSchema),
});

export type BoardEdgesUpsertResult = z.infer<typeof boardEdgesUpsertResultSchema>;

/** `board_viewport_write` payload and response. */
export const boardViewportWritePayloadSchema = z.object({
  viewport: boardViewportSchema,
});

export type BoardViewportWritePayload = z.infer<typeof boardViewportWritePayloadSchema>;

export const boardViewportWriteResultSchema = z.object({
  viewport: boardViewportSchema,
});

export type BoardViewportWriteResult = z.infer<typeof boardViewportWriteResultSchema>;

/**
 * LLM provider ids accepted in settings; mirrors `PROVIDER_IDS` in
 * `src-tauri/src/db/settings.rs`.
 */
export const LLM_PROVIDER_IDS = [
  'mock',
  'opencode',
  'anthropic',
  'openai',
  'google',
  'ollama',
] as const;

export const llmProviderIdSchema = z.enum(LLM_PROVIDER_IDS);

export type LlmProviderId = z.infer<typeof llmProviderIdSchema>;

/**
 * Providers that may own a keychain credential; mirrors `PROVIDER_IDS` in
 * `src-tauri/src/secrets.rs`. The mock provider has no key.
 */
export const KEY_PROVIDER_IDS = ['opencode', 'anthropic', 'openai', 'google', 'ollama'] as const;

export const llmKeyProviderIdSchema = z.enum(KEY_PROVIDER_IDS);

export type LlmKeyProviderId = z.infer<typeof llmKeyProviderIdSchema>;

export const LLM_MODEL_MAX_LENGTH = 200;
export const LLM_KEY_MAX_LENGTH = 4096;
/** Longest accepted base URL; mirrors `MAX_BASE_URL_LENGTH` in Rust. */
export const LLM_BASE_URL_MAX_LENGTH = 2048;

/**
 * The user-editable LLM preferences; mirrors `LlmSettingsUpdate` in Rust.
 *
 * `baseUrl` is the OpenAI-compatible chat-completions root. It is optional so
 * providers that do not use one stay simple, and empty means "not configured
 * yet". `llmSettingsSchema` requires the key itself for `opencode`.
 */
export const llmSettingsSetPayloadSchema = z.object({
  provider: llmProviderIdSchema,
  /** Empty means "use the provider's default model". */
  model: z.string().max(LLM_MODEL_MAX_LENGTH),
  baseUrl: z
    .string()
    .max(LLM_BASE_URL_MAX_LENGTH)
    .refine((value) => value.trim() === '' || isHttpsUrl(value), {
      message: 'The API base URL must be an https:// URL (or empty).',
    })
    .optional(),
  monthlyBudgetUsd: z.number().finite().min(0),
});

export type LlmSettingsSetPayload = z.infer<typeof llmSettingsSetPayloadSchema>;

/**
 * `llm_settings_get` / `llm_settings_set` result. `promptVersion` is a
 * read-only echo of `PROMPT_VERSION`, never a stored preference. The
 * OpenAI-compatible provider needs its base URL field present, even when empty.
 */
export const llmSettingsSchema = llmSettingsSetPayloadSchema
  .extend({
    promptVersion: z.string().min(1),
  })
  .superRefine((settings, ctx) => {
    if (settings.provider === 'opencode' && settings.baseUrl === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['baseUrl'],
        message: 'The OpenAI-compatible provider needs an API base URL setting.',
      });
    }
  });

export type LlmSettings = z.infer<typeof llmSettingsSchema>;

/**
 * Key presence reported by all three key commands. `lastFour` is present
 * exactly when a key is stored; the key itself never crosses this boundary.
 */
export const llmKeyStatusSchema = z
  .object({
    present: z.boolean(),
    lastFour: z.string().min(1).max(4).nullable(),
  })
  .refine((status) => status.present === (status.lastFour !== null), {
    message: 'lastFour is null exactly when no key is stored.',
  });

export type LlmKeyStatus = z.infer<typeof llmKeyStatusSchema>;

/** `llm_key_set` payload. Mirrors the `provider`/`key` arguments in Rust. */
export const llmKeySetPayloadSchema = z.object({
  provider: llmKeyProviderIdSchema,
  key: z.string().min(1).max(LLM_KEY_MAX_LENGTH),
});

export type LlmKeySetPayload = z.infer<typeof llmKeySetPayloadSchema>;

/** `llm_key_status` / `llm_key_get` / `llm_key_delete` payload. */
export const llmKeyProviderPayloadSchema = z.object({
  provider: llmKeyProviderIdSchema,
});

export type LlmKeyProviderPayload = z.infer<typeof llmKeyProviderPayloadSchema>;

/**
 * `llm_key_get` result. The one response that carries the secret: the reader
 * holds it only for the outgoing provider request, and never persists, renders,
 * logs, or includes it in an error.
 */
export const llmKeyGetResultSchema = z.object({
  key: z.string().min(1).max(LLM_KEY_MAX_LENGTH),
});

export type LlmKeyGetResult = z.infer<typeof llmKeyGetResultSchema>;

/**
 * Local (Ollama) generation contracts; mirror `LocalLlmStatus`, `LocalLlmInput`
 * and `LocalLlmOutcome` in `src-tauri/src/local_llm/mod.rs`.
 *
 * The renderer never talks to Ollama itself: `local_llm_complete` hands the
 * assembled prompt to the Rust side, which owns the loopback HTTP call.
 * `local_llm_status` always succeeds, with `running: false` when Ollama is down,
 * so Settings can show a plain state instead of an error.
 */

/** Longest accepted system prompt; mirrors `MAX_SYSTEM_CHARS` in Rust. */
export const LOCAL_LLM_SYSTEM_MAX_LENGTH = 32_000;

/** Longest accepted user prompt; mirrors `MAX_USER_CHARS` in Rust. */
export const LOCAL_LLM_USER_MAX_LENGTH = 400_000;

/** Bounds of the output and context budgets; mirror the Rust constants. */
export const LOCAL_LLM_MAX_OUTPUT_TOKENS = 32_768;
export const LOCAL_LLM_MIN_NUM_CTX = 2_048;
export const LOCAL_LLM_MAX_NUM_CTX = 32_768;

/**
 * Why the local server could not serve the request. `unsupported` is the
 * browser-mode fixture only: Rust never returns it.
 */
export const LOCAL_LLM_UNAVAILABLE_REASONS = ['notRunning', 'modelMissing', 'unsupported'] as const;

export const LOCAL_LLM_FAILED_REASONS = ['timeout', 'upstream'] as const;

export const LOCAL_LLM_FINISH_REASONS = ['stop', 'length', 'other'] as const;

export const localLlmStatusResultSchema = z.object({
  /** True when `/api/tags` answered, even if it listed no models. */
  running: z.boolean(),
  models: z.array(z.string().min(1).max(LLM_MODEL_MAX_LENGTH)),
  endpoint: z.string().min(1).max(LLM_BASE_URL_MAX_LENGTH),
});

export type LocalLlmStatus = z.infer<typeof localLlmStatusResultSchema>;

/** One `local_llm_complete` request; the Rust side repeats every bound. */
export const localLlmCompletePayloadSchema = z.object({
  /**
   * An Ollama tag such as `qwen3:4b`; mirrors `is_model_tag` in
   * `src-tauri/src/local_llm/mod.rs` as well as the 200-character cap, so a bad
   * setting fails here instead of reaching the command.
   */
  model: z
    .string()
    .trim()
    .min(1)
    .max(LLM_MODEL_MAX_LENGTH)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/),
  system: z.string().min(1).max(LOCAL_LLM_SYSTEM_MAX_LENGTH),
  user: z.string().min(1).max(LOCAL_LLM_USER_MAX_LENGTH),
  maxOutputTokens: z.number().int().min(1).max(LOCAL_LLM_MAX_OUTPUT_TOKENS),
  temperature: z.number().finite().min(0).max(2),
  numCtx: z.number().int().min(LOCAL_LLM_MIN_NUM_CTX).max(LOCAL_LLM_MAX_NUM_CTX),
});

export type LocalLlmCompletePayload = z.infer<typeof localLlmCompletePayloadSchema>;

/** The `local_llm_complete` result, tagged by `status`. */
export const localLlmOutcomeSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ok'),
    text: z.string(),
    usage: z.object({
      inputTokens: z.number().int().min(0),
      outputTokens: z.number().int().min(0),
    }),
    finishReason: z.enum(LOCAL_LLM_FINISH_REASONS),
  }),
  z.object({
    status: z.literal('unavailable'),
    reason: z.enum(LOCAL_LLM_UNAVAILABLE_REASONS),
    message: z.string().min(1),
    model: z.string().max(LLM_MODEL_MAX_LENGTH),
  }),
  z.object({
    status: z.literal('failed'),
    reason: z.enum(LOCAL_LLM_FAILED_REASONS),
    message: z.string().min(1),
  }),
]);

export type LocalLlmOutcome = z.infer<typeof localLlmOutcomeSchema>;

/**
 * Local runtime download contracts (TASKS M5); mirror `RuntimePhase` and
 * `RuntimeState` in `src-tauri/src/local_runtime/mod.rs`.
 *
 * `local_runtime_install` starts a background worker and returns at once, so
 * the caller polls `local_runtime_state`. `completed`/`total` are byte counts of
 * the active phase and may be stale or zero once it settles. `archiveBytes` is
 * the pinned archive size for this platform, so the confirmation dialog can
 * quote the real download; it is 0 when the platform has no pinned archive.
 * `message` is a user-facing sentence present only on `failed`; `version` is
 * present on `ready`.
 */

/** Every phase the download worker reports. */
export const LOCAL_RUNTIME_PHASES = [
  'idle',
  'downloading',
  'extracting',
  'ready',
  'failed',
  'cancelled',
] as const;

export const localRuntimePhaseSchema = z.enum(LOCAL_RUNTIME_PHASES);

export type LocalRuntimePhase = z.infer<typeof localRuntimePhaseSchema>;

/** Longest accepted failure message; Rust sentences stay well below this. */
export const LOCAL_RUNTIME_MESSAGE_MAX_LENGTH = 500;

/** Longest accepted runtime version, such as `0.40.17`. */
export const LOCAL_RUNTIME_VERSION_MAX_LENGTH = 64;

export const localRuntimeStateSchema = z.object({
  phase: localRuntimePhaseSchema,
  completed: z.number().int().min(0),
  total: z.number().int().min(0),
  /** Pinned archive size for this platform; 0 when the platform is unsupported. */
  archiveBytes: z.number().int().nonnegative(),
  message: z.string().min(1).max(LOCAL_RUNTIME_MESSAGE_MAX_LENGTH).optional(),
  version: z.string().min(1).max(LOCAL_RUNTIME_VERSION_MAX_LENGTH).optional(),
});

export type LocalRuntimeState = z.infer<typeof localRuntimeStateSchema>;

/**
 * Local service contracts; mirror `LocalServiceStatus` and `LocalModelState` in
 * the Rust local-runtime commands.
 *
 * `mode` says where the server comes from: an Ollama the user installed
 * (`external`), the portable runtime this app manages (`managed`), or neither
 * (`notInstalled`). `endpoint` is empty only when nothing is installed.
 * `version` is present only for a managed runtime.
 *
 * A model pull is asynchronous: `local_model_pull` starts a worker and returns
 * the state at that moment, and the caller polls `local_model_state`. `model`
 * may be empty while idle; `message` is present only on `failed`, and
 * `completed`/`total` are byte counts.
 */

export const LOCAL_SERVICE_MODES = ['external', 'managed', 'notInstalled'] as const;

export const localServiceModeSchema = z.enum(LOCAL_SERVICE_MODES);

export type LocalServiceMode = z.infer<typeof localServiceModeSchema>;

export const localServiceStatusSchema = z.object({
  mode: localServiceModeSchema,
  /** Loopback base URL; empty only when no runtime is installed. */
  endpoint: z.string().max(300),
  running: z.boolean(),
  models: z.array(z.string().min(1).max(LLM_MODEL_MAX_LENGTH)),
  /** Present only for a managed runtime, such as `0.40.17`. */
  version: z.string().min(1).max(64).optional(),
});

export type LocalServiceStatus = z.infer<typeof localServiceStatusSchema>;

export const LOCAL_MODEL_PHASES = ['idle', 'pulling', 'ready', 'failed', 'cancelled'] as const;

export const localModelPhaseSchema = z.enum(LOCAL_MODEL_PHASES);

export type LocalModelPhase = z.infer<typeof localModelPhaseSchema>;

export const localModelStateSchema = z.object({
  phase: localModelPhaseSchema,
  /** The tagged model being pulled; empty while idle. */
  model: z.string().max(LLM_MODEL_MAX_LENGTH),
  completed: z.number().int().min(0),
  total: z.number().int().min(0),
  /** Present only on `failed`. */
  message: z.string().min(1).max(LOCAL_RUNTIME_MESSAGE_MAX_LENGTH).optional(),
});

export type LocalModelState = z.infer<typeof localModelStateSchema>;

/** `local_model_pull` payload; the tag rules match every other local LLM call. */
export const localModelPullPayloadSchema = z.object({
  model: z
    .string()
    .trim()
    .min(1)
    .max(LLM_MODEL_MAX_LENGTH)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/),
});

export type LocalModelPullPayload = z.infer<typeof localModelPullPayloadSchema>;

/** Result schemas keyed by command name. Every registered command needs one. */
export const commandResultSchemas = {
  app_info: appInfoSchema,
  import_pdf: importResultSchema,
  import_url: urlImportResultSchema,
  pdf_density_check: pdfDensitySchema,
  backup_create: backupInfoSchema,
  backup_restore: restoreResultSchema,
  backup_list: backupListResultSchema,
  backup_list_in: backupListInResultSchema,
  backup_restore_from: backupRestoreFromResultSchema,
  lookup_metadata: lookupMetadataResultSchema,
  import_metadata: importResultSchema,
  update_source_metadata: updateSourceMetadataResultSchema,
  sources_list: sourceListResultSchema,
  source_reading_status_set: sourceReadingStatusResultSchema,
  source_last_read_set: sourceLastReadSetResultSchema,
  source_delete: sourceDeleteResultSchema,
  maintenance_deleted_summary: maintenanceDeletedSummarySchema,
  maintenance_purge: maintenancePurgeResultSchema,
  source_pdf_read: sourcePdfReadResultSchema,
  extraction_cache_read: extractionCacheReadSchema,
  extraction_cache_write: extractionCacheWriteResultSchema,
  search_all: searchResultSchema,
  source_fts_body_set: sourceBodySetResultSchema,
  sources_fts_backfill: sourcesBackfillResultSchema,
  merge_duplicate: mergeDuplicateResultSchema,
  link_source_file: linkSourceFileResultSchema,
  duplicate_status: duplicateStatusSchema,
  source_duplicates_scan: sourceDuplicatesScanResultSchema,
  store_write: storeWriteResultSchema,
  store_read: storeReadResultSchema,
  store_delete: storeDeleteResultSchema,
  notes_list: notesListResultSchema,
  notes_get: notesGetResultSchema,
  notes_create: notesCreateResultSchema,
  notes_update: notesUpdateResultSchema,
  notes_delete: notesDeleteResultSchema,
  annotations_list: annotationsListResultSchema,
  annotation_create: annotationResultSchema,
  annotation_update: annotationResultSchema,
  annotation_reanchor: annotationResultSchema,
  annotation_delete: annotationDeleteResultSchema,
  note_refs_sync: noteRefsListResultSchema,
  note_refs_list: noteRefsListResultSchema,
  note_refs_get: noteRefResultSchema,
  passage_ref_save: noteRefResultSchema,
  backlinks_for_source: backlinksForSourceResultSchema,
  source_tags_set: sourceTagsResultSchema,
  source_tags_get: sourceTagsResultSchema,
  brief_save: briefResultSchema,
  brief_get: briefGetResultSchema,
  briefs_list: briefsListResultSchema,
  brief_usage_month: briefUsageMonthResultSchema,
  sources_csl_list: cslSourceListResultSchema,
  export_save: exportSaveResultSchema,
  board_state_get: boardStateGetResultSchema,
  board_nodes_upsert: boardNodesUpsertResultSchema,
  board_node_delete: boardDeleteResultSchema,
  board_edges_upsert: boardEdgesUpsertResultSchema,
  board_edge_delete: boardDeleteResultSchema,
  board_viewport_write: boardViewportWriteResultSchema,
  projects_list: projectsListResultSchema,
  projects_create: projectResultSchema,
  projects_rename: projectResultSchema,
  projects_archive: projectResultSchema,
  projects_unarchive: projectResultSchema,
  project_sources_add: projectMembershipSchema,
  project_sources_remove: projectSourceRemovalSchema,
  project_sources_list: projectSourcesResultSchema,
  llm_key_set: llmKeyStatusSchema,
  llm_key_status: llmKeyStatusSchema,
  llm_key_get: llmKeyGetResultSchema,
  llm_key_delete: llmKeyStatusSchema,
  llm_settings_get: llmSettingsSchema,
  llm_settings_set: llmSettingsSchema,
  local_llm_status: localLlmStatusResultSchema,
  local_llm_complete: localLlmOutcomeSchema,
  local_runtime_state: localRuntimeStateSchema,
  local_runtime_install: localRuntimeStateSchema,
  local_runtime_cancel: localRuntimeStateSchema,
  local_service_start: localServiceStatusSchema,
  local_service_status: localServiceStatusSchema,
  local_service_stop: localServiceStatusSchema,
  local_model_state: localModelStateSchema,
  local_model_pull: localModelStateSchema,
  local_model_cancel: localModelStateSchema,
} satisfies Record<string, z.ZodType>;

/**
 * Looks up the response schema for a command. Unknown commands return
 * `undefined`, which `invoke` reports as a missing contract rather than
 * trusting the payload.
 */
export function resultSchemaFor(command: string): z.ZodType | undefined {
  const schemas: Record<string, z.ZodType | undefined> = commandResultSchemas;
  return schemas[command];
}

/** Raised for a failed command and for a response that fails its schema. */
export class IpcError extends Error {
  readonly code: CommandErrorCode;
  readonly details: unknown;

  constructor(error: CommandError) {
    super(error.message);
    this.name = 'IpcError';
    this.code = error.code;
    this.details = error.details;
  }

  toCommandError(): CommandError {
    return this.details === undefined
      ? { code: this.code, message: this.message }
      : { code: this.code, message: this.message, details: this.details };
  }
}

/**
 * Parses a command response. A malformed payload becomes a typed `IpcError`
 * with `E_INTERNAL`; issue paths and codes are kept, payload values are not.
 */
export function parseCommandResult<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (parsed.success) {
    return parsed.data;
  }

  throw new IpcError({
    code: 'E_INTERNAL',
    message: 'The application returned a response that does not match its contract.',
    details: {
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        code: issue.code,
      })),
    },
  });
}

/**
 * Normalises anything thrown across the IPC boundary into an `IpcError`.
 * Objects that are not a `CommandError` shape become `E_INTERNAL`.
 */
export function toCommandError(value: unknown): IpcError {
  if (value instanceof IpcError) {
    return value;
  }

  const parsed = commandErrorSchema.safeParse(value);
  if (parsed.success) {
    return new IpcError(parsed.data);
  }

  return new IpcError({
    code: 'E_INTERNAL',
    message: 'The application failed with an error that does not match the CommandError contract.',
    details: { received: describeValue(value) },
  });
}

function describeValue(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}
