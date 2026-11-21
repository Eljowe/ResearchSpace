import type { Anchor } from '../anchor/types';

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
}
