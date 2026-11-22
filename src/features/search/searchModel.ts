/**
 * Pure helpers for the search screen.
 *
 * The desktop returns FTS5 snippets already marked with `[` `]`. The browser
 * fallback builds the same shape locally, so one `splitSnippetMarks` renders
 * both paths and the integration test can assert the grouping.
 */

import type { SearchHit } from '../../services/contracts';

export interface SearchGroups {
  sources: SearchHit[];
  notes: SearchHit[];
}

/** Splits FTS-style snippets into plain and marked segments. */
export interface SnippetSegment {
  text: string;
  marked: boolean;
}

const MAX_SNIPPET_LENGTH = 180;
const SNIPPET_CONTEXT = 60;

function queryTokens(query: string): string[] {
  const seen = new Set<string>();
  const tokens: string[] = [];

  for (const token of query.split(/[^\p{L}\p{N}_]+/u)) {
    if (token.length === 0) continue;
    const key = token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tokens.push(token);
  }

  return tokens;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function truncate(text: string, length = MAX_SNIPPET_LENGTH): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return collapsed.length > length ? `${collapsed.slice(0, length - 1)}…` : collapsed;
}

/**
 * Builds a browser-mode snippet with `[term]` marks around each match.
 *
 * A query with no token falls back to a plain truncated excerpt, matching the
 * desktop path's "no results" rather than throwing. The window starts at the
 * first match so the marked term is always visible.
 */
export function makeSnippet(text: string, query: string, context = SNIPPET_CONTEXT): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length === 0) return '';

  const tokens = queryTokens(query);
  if (tokens.length === 0) return truncate(collapsed);

  const lowered = collapsed.toLowerCase();
  let firstMatch = -1;
  for (const token of tokens) {
    const index = lowered.indexOf(token.toLowerCase());
    if (index !== -1 && (firstMatch === -1 || index < firstMatch)) firstMatch = index;
  }
  if (firstMatch === -1) return truncate(collapsed);

  const start = Math.max(0, firstMatch - context);
  const end = Math.min(collapsed.length, firstMatch + context + 1);
  let window = collapsed.slice(start, end);
  if (start > 0) window = `…${window}`;
  if (end < collapsed.length) window = `${window}…`;

  const pattern = new RegExp(`(${tokens.map(escapeRegExp).join('|')})`, 'gi');
  return window.replace(pattern, '[$1]');
}

/** Splits `…self-[attention]…` into plain and marked segments for rendering. */
export function splitSnippetMarks(snippet: string): SnippetSegment[] {
  if (snippet.length === 0) return [];

  const segments: SnippetSegment[] = [];
  let cursor = 0;

  while (cursor < snippet.length) {
    const open = snippet.indexOf('[', cursor);
    if (open === -1) {
      segments.push({ text: snippet.slice(cursor), marked: false });
      break;
    }

    const close = snippet.indexOf(']', open + 1);
    if (close === -1) {
      segments.push({ text: snippet.slice(cursor), marked: false });
      break;
    }

    if (open > cursor) segments.push({ text: snippet.slice(cursor, open), marked: false });
    segments.push({ text: snippet.slice(open + 1, close), marked: true });
    cursor = close + 1;
  }

  return segments.filter((segment) => segment.text.length > 0);
}

/**
 * Destination for one hit. Papers keep their reader route; a note is addressed
 * by the notes screen's existing `?note=<id>` parameter, so a reload or a
 * back/forward navigation lands on the same note.
 */
export function searchHitPath(hit: Pick<SearchHit, 'kind' | 'id'>): string {
  if (hit.kind === 'source') return `/reader/${encodeURIComponent(hit.id)}`;
  return `/notes?note=${encodeURIComponent(hit.id)}`;
}

/** Groups hits in the order the page renders them. */
export function groupSearchResults(hits: readonly SearchHit[]): SearchGroups {
  const sources: SearchHit[] = [];
  const notes: SearchHit[] = [];

  for (const hit of hits) {
    if (hit.kind === 'source') sources.push(hit);
    else notes.push(hit);
  }

  return { sources, notes };
}
