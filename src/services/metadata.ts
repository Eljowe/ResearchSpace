/**
 * Adding a paper by its DOI or arXiv id.
 *
 * The renderer parses what the user typed, asks Crossref/arXiv through
 * `lookup_metadata`, and records the returned CSL with `import_metadata`. Both
 * commands live in `src-tauri/src/commands/metadata.rs`; in a plain browser
 * there is no fetcher and no database, so both calls fail with a typed
 * `E_VALIDATION` instead of pretending to add a paper.
 *
 * Parsing is deliberately strict: a string that is not a recognisable DOI or
 * arXiv id returns null, and the caller shows the invalid-input state. Nothing
 * is guessed from a title-shaped string.
 */

import { normalizeDoi } from '../features/library/mergeModel';
import {
  IpcError,
  importMetadataPayloadSchema,
  lookupMetadataPayloadSchema,
  type ImportResult,
  type LookupMetadataResult,
} from './contracts';
import { invoke, isTauriRuntime } from './ipc';

/** A user-entered DOI or arXiv id in its canonical form. */
export type BibliographicIdentifier =
  { kind: 'doi'; value: string } | { kind: 'arxiv'; value: string };

/** Registrant prefix: `10.` and 4-9 digits, then a non-empty suffix. */
const DOI_PATTERN = /^10\.\d{4,9}\/\S+$/;

/** The two arXiv id shapes `validate_arxiv_id` in Rust accepts. */
const NEW_ARXIV_PATTERN = /^\d{4}\.\d{4,5}(v\d+)?$/;
const OLD_ARXIV_PATTERN = /^[a-z-]+\/\d{7}$/;

/** `arxiv.org/abs/<id>` and `arxiv.org/pdf/<id>.pdf`, with or without `www.`. */
const ARXIV_URL_PATTERN = /^https?:\/\/(?:www\.|export\.)?arxiv\.org\/(?:abs|pdf)\/(.+)$/i;

/** Longest input accepted, matching the cap on the command payload. */
const MAX_IDENTIFIER_LENGTH = 2048;

function normalizedDoi(raw: string): string | null {
  // `normalizeDoi` strips the resolver and `doi:`; the `www.doi.org` spelling is
  // the one resolver form it does not cover. A resolver URL may carry a query or
  // fragment, which is never part of the DOI.
  const withoutQuery = raw.replace(/[?#].*$/, '');
  return normalizeDoi(withoutQuery.replace(/^https?:\/\/www\.doi\.org\//i, ''));
}

function parseArxiv(raw: string): string | null {
  const withoutPrefix = raw.replace(/^arxiv:\s*/i, '').trim();
  const fromUrl = ARXIV_URL_PATTERN.exec(withoutPrefix)?.[1];
  const candidate = (fromUrl ?? withoutPrefix)
    .replace(/[?#].*$/, '')
    .replace(/\.pdf$/i, '')
    .trim();

  if (NEW_ARXIV_PATTERN.test(candidate) || OLD_ARXIV_PATTERN.test(candidate)) {
    return candidate;
  }
  return null;
}

/**
 * Parses one user string into a DOI or arXiv identifier, or null.
 *
 * Accepted: `10.5555/ABC`, `doi:10.5555/abc`, `https://doi.org/10.5555/abc`,
 * `1706.03762`, `1706.03762v7`, `hep-th/9901001`, `arxiv:1706.03762`, and the
 * `arxiv.org/abs|pdf` URL forms. A DOI is lowercased because the lookup and the
 * duplicate index compare it that way; an arXiv id keeps its case.
 */
export function parseBibliographicIdentifier(input: string): BibliographicIdentifier | null {
  const raw = input.trim();
  if (raw.length === 0 || raw.length > MAX_IDENTIFIER_LENGTH) return null;

  const arxiv = parseArxiv(raw);
  if (arxiv !== null) return { kind: 'arxiv', value: arxiv };

  const doi = normalizedDoi(raw);
  if (doi === null || !DOI_PATTERN.test(doi)) return null;
  return { kind: 'doi', value: doi };
}

function payloadError(error: {
  issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>;
}): IpcError {
  const first = error.issues[0];
  return new IpcError({
    code: 'E_VALIDATION',
    message: first?.message ?? 'The identifier is not valid.',
    details: {
      issues: error.issues.map((issue) => ({
        path: issue.path.join('.'),
        code: 'invalid',
      })),
    },
  });
}

/**
 * Looks the identifier up at Crossref or arXiv.
 *
 * @throws {IpcError} `E_VALIDATION` for a malformed identifier, or in a plain
 * browser with "DOI lookup needs the desktop app"; `E_METADATA_UPSTREAM` when
 * the provider fails or returns a non-2xx status (a missing record arrives as
 * HTTP 404 from that provider).
 */
export async function lookupMetadata(
  identifier: BibliographicIdentifier,
): Promise<LookupMetadataResult> {
  const payload =
    identifier.kind === 'doi' ? { doi: identifier.value } : { arxivId: identifier.value };
  const parsed = lookupMetadataPayloadSchema.safeParse(payload);
  if (!parsed.success) {
    throw payloadError(parsed.error);
  }

  if (!isTauriRuntime()) {
    throw new IpcError({
      code: 'E_VALIDATION',
      message: 'DOI lookup needs the desktop app.',
      details: { field: identifier.kind === 'doi' ? 'doi' : 'arxivId' },
    });
  }

  return invoke<LookupMetadataResult>('lookup_metadata', parsed.data);
}

/**
 * Records a looked-up CSL record as a source row without a PDF.
 *
 * The identifier is sent again so Rust can validate that it produced this
 * record; an existing DOI comes back as `duplicate` with the stored source id
 * instead of an error, so the caller can open the dialog.
 *
 * @throws {IpcError} `E_VALIDATION` for a malformed record or identifier, or in
 * a plain browser with "Adding a paper by DOI needs the desktop app".
 */
export async function importMetadata(
  csl: unknown,
  doi?: string,
  arxivId?: string,
): Promise<ImportResult> {
  const payload: { csl: unknown; doi?: string; arxivId?: string } = { csl };
  if (doi !== undefined) payload.doi = doi;
  if (arxivId !== undefined) payload.arxivId = arxivId;

  const parsed = importMetadataPayloadSchema.safeParse(payload);
  if (!parsed.success) {
    throw payloadError(parsed.error);
  }

  if (!isTauriRuntime()) {
    throw new IpcError({
      code: 'E_VALIDATION',
      message: 'Adding a paper by DOI needs the desktop app.',
      details: { field: 'doi' },
    });
  }

  return invoke<ImportResult>('import_metadata', parsed.data);
}
