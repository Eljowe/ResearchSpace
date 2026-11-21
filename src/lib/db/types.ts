import type { Anchor } from '../anchor/types';
import type { ClaimAnchor, CoverageStats } from '../brief/coverage';
import type { Brief } from '../brief/schema';

export type SourceStatus = 'queued' | 'reading' | 'read' | 'archived';
export type SourceKind = 'pdf' | 'doi' | 'arxiv';

export interface Source {
  id: string;
  title: string;
  authors: string[];
  year: number | null;
  venue: string;
  status: SourceStatus;
  tags: string[];
  kind: SourceKind;
  /** ISO-8601 UTC. */
  addedAt: string;
  pages?: number;
  /** 0..1 reading progress. */
  progress?: number;
}

export interface Note {
  id: string;
  title: string;
  body: string;
  /** Sources referenced by the note (citation chips). */
  sourceIds: string[];
  tags: string[];
  /** ISO-8601 UTC. */
  updatedAt: string;
}

export interface Annotation {
  id: string;
  sourceId: string;
  anchor: Anchor;
  comment: string;
  /** Token name, resolved to a CSS variable in the UI. */
  color: 'accent' | 'success' | 'warning' | 'danger';
  createdAt: string;
}

/**
 * Token usage for one stored brief; structurally the provider's `TokenUsage`
 * without pulling a service type into the lib layer.
 */
export interface BriefUsage {
  inputTokens: number;
  outputTokens: number;
}

/** Brief cache identity (ARCHITECTURE section 10). */
export interface BriefCacheKey {
  contentHash: string;
  promptVersion: string;
  model: string;
}

/**
 * A persisted brief plus its anchor rows and coverage. The in-memory store
 * keeps the whole record; the SQLite store will split `anchors` into their own
 * table behind the same repository methods.
 */
export interface BriefRecord {
  id: string;
  sourceId: string;
  contentHash: string;
  promptVersion: string;
  model: string;
  brief: Brief;
  anchors: ClaimAnchor[];
  coverage: CoverageStats;
  usage: BriefUsage;
  /** Provider calls used; 2 means one validation retry. */
  attempts: number;
  /** ISO-8601 UTC. */
  createdAt: string;
}

/**
 * The persistence seam. The in-memory implementation backs the browser build;
 * a SQLite-backed implementation will target the Tauri shell behind this same
 * interface. All methods are synchronous because the browser store is.
 */
export interface Repository {
  listSources(): Source[];
  getSource(id: string): Source | undefined;
  addSource(source: Source): Source;
  updateSource(id: string, patch: Partial<Omit<Source, 'id'>>): Source | undefined;

  listNotes(): Note[];
  getNote(id: string): Note | undefined;
  saveNote(note: Note): Note;
  deleteNote(id: string): boolean;

  listAnnotations(sourceId?: string): Annotation[];
  addAnnotation(annotation: Annotation): Annotation;
  removeAnnotation(id: string): boolean;

  /** Briefs for one source, newest first. */
  listBriefs(sourceId: string): BriefRecord[];
  /** Cache lookup on `(contentHash, promptVersion, model)`. */
  getBrief(sourceId: string, key: BriefCacheKey): BriefRecord | undefined;
  /** Insert or replace the record for the same cache key; returns the stored copy. */
  saveBrief(record: BriefRecord): BriefRecord;
  /** Every anchor row of every brief for the source, in brief order. */
  listAnchors(sourceId: string): ClaimAnchor[];
}
