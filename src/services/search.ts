/**
 * Global search over papers and notes.
 *
 * Desktop: `search_all` runs FTS5 over `source_fts` and `note_fts` and returns
 * merged, bm25-ranked hits with `[term]` snippets.
 *
 * Browser: there is no FTS5, so the fallback does a case-insensitive scan over
 * the shared in-memory repository and builds the same snippet shape. It is a
 * clearly marked stand-in for the desktop index, not a second search engine.
 */

import { repository } from '../db/memory';
import { makeSnippet } from '../features/search/searchModel';
import type { Note, Source } from '../lib/db/types';
import {
  IpcError,
  searchAllPayloadSchema,
  sourceBodySetPayloadSchema,
  type SearchAllPayload,
  type SearchHit,
  type SearchResult,
  type SourceBodySetResult,
  type SourcesBackfillResult,
} from './contracts';
import { invoke, isTauriRuntime } from './ipc';
import { readBrowserProjectSources } from './projects';

const DEFAULT_LIMIT = 50;

/** One search response: ranked hits plus whether paper text is indexed yet. */
export interface SearchResponse {
  hits: SearchHit[];
  /**
   * Desktop: whether any live paper has an indexed body. The browser fallback
   * has no FTS body index, so it leaves this undefined instead of claiming a
   * backfill will happen.
   */
  hasIndexedBody: boolean | undefined;
}

function queryTokens(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^\p{L}\p{N}_]+/u)
    .filter((token) => token.length > 0);
}

function countMatches(haystack: string, tokens: readonly string[]): number {
  let count = 0;
  for (const token of tokens) {
    let index = haystack.indexOf(token);
    while (index !== -1) {
      count += 1;
      index = haystack.indexOf(token, index + token.length);
    }
  }
  return count;
}

function sourceHaystack(source: Source): string {
  return [source.title, source.authors.join(' '), source.venue, source.tags.join(' '), source.year]
    .filter((part) => part !== null && part !== undefined && String(part).length > 0)
    .join(' ');
}

function noteHaystack(note: Note): string {
  return [note.title, note.body, note.tags.join(' ')].join(' ');
}

function noteTitle(note: Note): string {
  const title = note.title.trim();
  if (title.length > 0) return title;
  const firstLine = note.body
    .split('\n')
    .map((line) => line.replace(/^#+\s*/, '').trim())
    .find((line) => line.length > 0);
  return firstLine ?? 'Untitled note';
}

/** Browser fallback: a case-insensitive repository scan, marked as an FTS stand-in. */
export function searchInBrowser(payload: SearchAllPayload): SearchHit[] {
  const tokens = queryTokens(payload.query);
  if (tokens.length === 0) return [];

  const limit = payload.limit ?? DEFAULT_LIMIT;
  const hits: SearchHit[] = [];
  let projectMembers: ReadonlySet<string> | null = null;

  if (payload.projectId !== undefined) {
    // An unknown project scopes the search to nothing, as `search_all` does.
    const members = readBrowserProjectSources(payload.projectId);
    if (members === undefined) return [];
    projectMembers = new Set(members);
  }

  for (const source of repository.listSources()) {
    if (projectMembers !== null && !projectMembers.has(source.id)) continue;
    const haystack = sourceHaystack(source).toLowerCase();
    const titleMatches = countMatches(source.title.toLowerCase(), tokens);
    const totalMatches = countMatches(haystack, tokens);
    if (totalMatches === 0) continue;

    hits.push({
      kind: 'source',
      id: source.id,
      title: source.title,
      snippet: makeSnippet(
        [source.title, source.authors.join(' '), source.venue].join(' · '),
        payload.query,
      ),
      score: -(titleMatches * 3 + totalMatches),
    });
  }

  for (const note of repository.listNotes()) {
    if (
      payload.projectId !== undefined &&
      note.projectId !== undefined &&
      note.projectId !== null &&
      note.projectId !== payload.projectId
    ) {
      continue;
    }
    const haystack = noteHaystack(note).toLowerCase();
    const titleMatches = countMatches(noteTitle(note).toLowerCase(), tokens);
    const totalMatches = countMatches(haystack, tokens);
    if (totalMatches === 0) continue;

    hits.push({
      kind: 'note',
      id: note.id,
      title: noteTitle(note),
      snippet: makeSnippet(`${noteTitle(note)} · ${note.body}`, payload.query),
      score: -(titleMatches * 3 + totalMatches),
    });
  }

  hits.sort((left, right) => {
    if (left.score !== right.score) return left.score - right.score;
    if (left.kind !== right.kind) return left.kind === 'source' ? -1 : 1;
    return left.id.localeCompare(right.id);
  });

  return hits.slice(0, limit);
}

/**
 * Searches papers and notes. `projectId` scopes the hits the way `search_all`
 * does: paper hits must be members, and a note hit is either unfiled or filed
 * under the same project.
 *
 * @throws {IpcError} `E_VALIDATION` for a malformed payload, or the command's
 * own error when the index cannot be read.
 */
export async function searchAll(
  query: string,
  limit?: number,
  projectId?: string,
): Promise<SearchResponse> {
  const input: Record<string, unknown> = { query };
  if (limit !== undefined) input.limit = limit;
  if (projectId !== undefined) input.projectId = projectId;

  const parsed = searchAllPayloadSchema.safeParse(input);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new IpcError({
      code: 'E_VALIDATION',
      message: first?.message ?? 'The search query is not valid.',
      details: {
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          code: issue.code,
        })),
      },
    });
  }

  if (!isTauriRuntime()) {
    return { hits: searchInBrowser(parsed.data), hasIndexedBody: undefined };
  }

  const result = await invoke<SearchResult>('search_all', parsed.data);
  return { hits: result.results, hasIndexedBody: result.hasIndexedBody };
}

/**
 * Stores one paper's extracted text for the index (`sources_fts_body_set`).
 *
 * Browser mode has no FTS body index and keeps searching the repository, so
 * this is a no-op there. Errors are the caller's: the import queue treats body
 * indexing as best effort and the next launch's backfill retries it.
 */
export async function indexSourceBody(sourceId: string, text: string): Promise<void> {
  if (!isTauriRuntime()) return;

  const parsed = sourceBodySetPayloadSchema.safeParse({ sourceId, text });
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new IpcError({
      code: 'E_VALIDATION',
      message: first?.message ?? 'That paper id is not valid.',
      details: { field: 'sourceId' },
    });
  }

  await invoke<SourceBodySetResult>('source_fts_body_set', parsed.data);
}

/**
 * Re-reads every live paper's stored text into the index once per app start
 * (`sources_fts_backfill`). Browser mode returns undefined without a command.
 */
export async function backfillSourceBodies(): Promise<SourcesBackfillResult | undefined> {
  if (!isTauriRuntime()) return undefined;
  return invoke<SourcesBackfillResult>('sources_fts_backfill');
}
