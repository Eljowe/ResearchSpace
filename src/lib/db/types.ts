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
  /**
   * CSL DOI when one is known; the library's duplicate scan groups on it.
   * Optional so existing seed rows and imports stay valid before metadata.
   */
  doi?: string | null;
  /**
   * Stored `sources.abstract` when one is known; the board card's summary.
   * Optional so existing seed rows and imports stay valid before metadata.
   */
  abstract?: string | null;
  /**
   * Stored `sources.url` when one is known; the board card's origin line.
   * Optional for the same reason as `abstract`.
   */
  url?: string | null;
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
  /**
   * Project scope when the note is filed under one. Absent or null means
   * "visible in every project"; mirrors the nullable `notes.project_id`.
   */
  projectId?: string | null;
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
  /**
   * Provider id that produced the latest run, when known. Stored for the
   * monthly budget's billing check; older records may omit it.
   */
  provider?: string;
  brief: Brief;
  anchors: ClaimAnchor[];
  coverage: CoverageStats;
  usage: BriefUsage;
  /** Provider calls used; 2 means one validation retry. */
  attempts: number;
  /** ISO-8601 UTC. */
  createdAt: string;
}

export type BoardNodeKind = 'paper' | 'note' | 'text' | 'group';

/** The four node kinds a board card may carry (UX section 11). */
export const BOARD_NODE_KINDS = [
  'paper',
  'note',
  'text',
  'group',
] as const satisfies readonly BoardNodeKind[];

/** The five relation kinds a board edge may carry (UX section 11). */
export type BoardEdgeKind = 'cites' | 'extends' | 'supports' | 'contradicts' | 'related';

export const BOARD_EDGE_KINDS = [
  'cites',
  'extends',
  'supports',
  'contradicts',
  'related',
] as const satisfies readonly BoardEdgeKind[];

/** One node of the board layout. Coordinates are board units, not screen pixels. */
export interface BoardNode {
  id: string;
  kind: BoardNodeKind;
  /** Source id for `paper`, note id for `note`; null for `text` and `group`. */
  refId: string | null;
  x: number;
  y: number;
  /** Persisted frame size; only groups are resizable. */
  w?: number;
  h?: number;
  /** Persisted stacking order, stable across reloads. */
  z: number;
  collapsed: boolean;
  /** Group node id when the node belongs to a group frame. */
  parent?: string;
  /** Display snapshot so a placeholder stays readable after its reference is gone. */
  title?: string;
  /** Body of a free-text node. */
  body?: string;
  /**
   * Project scope when the node was created inside one. Absent or null means
   * "visible in every project"; mirrors the nullable `board_nodes.project_id`.
   */
  projectId?: string | null;
}

export interface BoardEdge {
  id: string;
  from: string;
  to: string;
  kind: BoardEdgeKind;
  label?: string;
}

/** Pan/zoom position of the board canvas, in React Flow viewport units. */
export interface BoardViewport {
  x: number;
  y: number;
  zoom: number;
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

  /*
   * Board persistence (`board_nodes`, `board_edges`, one viewport row). The
   * Tauri commands land behind these same methods; the memory store is the
   * browser-build implementation of the seam.
   */
  listBoardNodes(): BoardNode[];
  /** Upsert by id; returns the stored rows. */
  saveBoardNodes(nodes: readonly BoardNode[]): BoardNode[];
  /** Removes the node and every edge touching it. */
  deleteBoardNode(id: string): boolean;
  listBoardEdges(): BoardEdge[];
  saveBoardEdges(edges: readonly BoardEdge[]): BoardEdge[];
  deleteBoardEdge(id: string): boolean;
  getBoardViewport(): BoardViewport | null;
  saveBoardViewport(viewport: BoardViewport): BoardViewport;
}
