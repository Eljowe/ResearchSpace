import type {
  Annotation,
  BoardEdge,
  BoardNode,
  BoardViewport,
  BriefCacheKey,
  BriefRecord,
  Note,
  Repository,
  Source,
} from '../lib/db/types';
import type { ClaimAnchor } from '../lib/brief/coverage';
import { seedAnnotationData, seedLibrary, seedNoteData } from './seed';

export interface MemorySeed {
  sources?: Source[];
  notes?: Note[];
  annotations?: Annotation[];
  briefs?: BriefRecord[];
  boardNodes?: BoardNode[];
  boardEdges?: BoardEdge[];
  boardViewport?: BoardViewport | null;
}

function cloneSource(source: Source): Source {
  return { ...source, authors: [...source.authors], tags: [...source.tags] };
}

/**
 * Display-only details for a few shared seed papers: a one-sentence abstract
 * and an origin URL, so the browser build shows the board card's summary and
 * origin line. The rest stay without, which keeps the empty case visible.
 */
const seedDisplayDetails: Readonly<Record<string, { abstract: string; url: string }>> = {
  'src-001': {
    abstract:
      'Sparse routing reaches dense-model quality with far fewer floating point operations per token, and a small load-balancing loss keeps expert utilisation stable.',
    url: 'https://example.org/tmlr/sparse-routing',
  },
  'src-002': {
    abstract:
      'The Transformer replaces recurrence with attention alone, improving translation quality while training in a fraction of the time.',
    url: 'https://arxiv.org/abs/1706.03762',
  },
  'src-003': {
    abstract:
      'Retrieval-augmented generation pairs a parametric sequence model with a dense passage index, improving knowledge-intensive tasks without task-specific architectures.',
    url: 'https://arxiv.org/abs/2005.11401',
  },
};

function withSeedDisplayDetails(source: Source): Source {
  const details = seedDisplayDetails[source.id];
  return details === undefined ? source : { ...source, ...details };
}

function cloneNote(note: Note): Note {
  return { ...note, sourceIds: [...note.sourceIds], tags: [...note.tags] };
}

function cloneBoardNode(node: BoardNode): BoardNode {
  return { ...node };
}

function cloneBoardEdge(edge: BoardEdge): BoardEdge {
  return { ...edge };
}

/**
 * Starter layout for the browser build: the first three library papers and one
 * note, wired with two seeded relations. It is deliberately derived from the
 * shared fixtures so a custom `sources` seed starts with an empty board.
 */
function defaultBoardNodes(): BoardNode[] {
  const papers = seedLibrary.slice(0, 3).map((source, index) => ({
    id: `board-${source.id}`,
    kind: 'paper' as const,
    refId: source.id,
    x: 70 + index * 290,
    y: index === 1 ? 170 : 70,
    z: index + 1,
    collapsed: false,
    title: source.title,
  }));

  const notes = seedNoteData.slice(0, 1).map((note, index) => ({
    id: `board-${note.id}`,
    kind: 'note' as const,
    refId: note.id,
    x: 120,
    y: 360,
    z: papers.length + index + 1,
    collapsed: false,
    title: note.title,
  }));

  return [...papers, ...notes];
}

function defaultBoardEdges(): BoardEdge[] {
  const [first, second, third] = seedLibrary;
  const note = seedNoteData[0];
  const edges: BoardEdge[] = [];

  if (first !== undefined && second !== undefined) {
    edges.push({
      id: `edge-${first.id}-${second.id}`,
      from: `board-${first.id}`,
      to: `board-${second.id}`,
      kind: 'cites',
    });
  }
  if (second !== undefined && third !== undefined) {
    edges.push({
      id: `edge-${second.id}-${third.id}`,
      from: `board-${second.id}`,
      to: `board-${third.id}`,
      kind: 'extends',
    });
  }
  if (first !== undefined && note !== undefined) {
    edges.push({
      id: `edge-${note.id}-${first.id}`,
      from: `board-${note.id}`,
      to: `board-${first.id}`,
      kind: 'supports',
    });
  }

  return edges;
}

function cloneAnnotation(annotation: Annotation): Annotation {
  return {
    ...annotation,
    anchor: { ...annotation.anchor, rects: annotation.anchor.rects.map((rect) => ({ ...rect })) },
  };
}

/** Deep copy so callers can never mutate a stored brief or its anchors. */
function cloneBriefRecord(record: BriefRecord): BriefRecord {
  return structuredClone(record);
}

/**
 * Deterministic primary key: the cache key itself. A rerun for the same
 * `(sourceId, contentHash, promptVersion, model)` overwrites one row, which is
 * what the SQLite `ux_briefs_cache` unique index enforces too.
 */
export function briefRecordId(sourceId: string, key: BriefCacheKey): string {
  return [sourceId, key.contentHash, key.promptVersion, key.model].join('::');
}

function sameCacheKey(record: BriefRecord, key: BriefCacheKey): boolean {
  return (
    record.contentHash === key.contentHash &&
    record.promptVersion === key.promptVersion &&
    record.model === key.model
  );
}

/**
 * Synchronous in-memory repository. Seed defaults to the shared library
 * fixtures so every route sees the same six sources and two notes.
 */
export function createMemoryRepository(seed: MemorySeed = {}): Repository {
  const sources: Source[] = (seed.sources ?? seedLibrary.map(withSeedDisplayDetails)).map(
    cloneSource,
  );
  const notes: Note[] = (seed.notes ?? seedNoteData).map(cloneNote);
  const annotations: Annotation[] = (seed.annotations ?? seedAnnotationData).map(cloneAnnotation);
  const briefs: BriefRecord[] = (seed.briefs ?? []).map(cloneBriefRecord);
  // A caller who brings its own sources gets an empty board unless it also
  // supplies nodes; the shared fixtures get the starter layout.
  const usesSharedSources = seed.sources === undefined;
  const boardNodes: BoardNode[] = (
    seed.boardNodes ?? (usesSharedSources ? defaultBoardNodes() : [])
  ).map(cloneBoardNode);
  const boardEdges: BoardEdge[] = (
    seed.boardEdges ?? (usesSharedSources ? defaultBoardEdges() : [])
  ).map(cloneBoardEdge);
  let boardViewport: BoardViewport | null =
    seed.boardViewport === undefined || seed.boardViewport === null
      ? null
      : { ...seed.boardViewport };

  const findSource = (id: string): Source | undefined => sources.find((source) => source.id === id);
  const findNote = (id: string): Note | undefined => notes.find((note) => note.id === id);

  return {
    listSources(): Source[] {
      return sources.map(cloneSource);
    },

    getSource(id: string): Source | undefined {
      const source = findSource(id);
      return source === undefined ? undefined : cloneSource(source);
    },

    addSource(source: Source): Source {
      if (findSource(source.id) !== undefined) {
        throw new Error(`Source "${source.id}" already exists.`);
      }
      sources.unshift(cloneSource(source));
      return cloneSource(source);
    },

    updateSource(id: string, patch: Partial<Omit<Source, 'id'>>): Source | undefined {
      const index = sources.findIndex((source) => source.id === id);
      const current = sources[index];
      if (index === -1 || current === undefined) return undefined;
      const next: Source = { ...current, ...patch, id: current.id };
      sources[index] = next;
      return cloneSource(next);
    },

    listNotes(): Note[] {
      return [...notes].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(cloneNote);
    },

    getNote(id: string): Note | undefined {
      const note = findNote(id);
      return note === undefined ? undefined : cloneNote(note);
    },

    saveNote(note: Note): Note {
      const index = notes.findIndex((existing) => existing.id === note.id);
      if (index === -1) notes.push(cloneNote(note));
      else notes[index] = cloneNote(note);
      return cloneNote(note);
    },

    deleteNote(id: string): boolean {
      const index = notes.findIndex((note) => note.id === id);
      if (index === -1) return false;
      notes.splice(index, 1);
      return true;
    },

    listAnnotations(sourceId?: string): Annotation[] {
      return annotations
        .filter((annotation) => sourceId === undefined || annotation.sourceId === sourceId)
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .map(cloneAnnotation);
    },

    addAnnotation(annotation: Annotation): Annotation {
      if (annotations.some((existing) => existing.id === annotation.id)) {
        throw new Error(`Annotation "${annotation.id}" already exists.`);
      }
      annotations.push(cloneAnnotation(annotation));
      return cloneAnnotation(annotation);
    },

    removeAnnotation(id: string): boolean {
      const index = annotations.findIndex((annotation) => annotation.id === id);
      if (index === -1) return false;
      annotations.splice(index, 1);
      return true;
    },

    listBriefs(sourceId: string): BriefRecord[] {
      return briefs
        .filter((record) => record.sourceId === sourceId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map(cloneBriefRecord);
    },

    getBrief(sourceId: string, key: BriefCacheKey): BriefRecord | undefined {
      const record = briefs.find(
        (candidate) => candidate.sourceId === sourceId && sameCacheKey(candidate, key),
      );
      return record === undefined ? undefined : cloneBriefRecord(record);
    },

    saveBrief(record: BriefRecord): BriefRecord {
      const stored: BriefRecord = {
        ...cloneBriefRecord(record),
        id: briefRecordId(record.sourceId, record),
      };
      const index = briefs.findIndex(
        (candidate) => candidate.sourceId === stored.sourceId && sameCacheKey(candidate, stored),
      );
      if (index === -1) briefs.push(stored);
      else briefs[index] = stored;
      return cloneBriefRecord(stored);
    },

    listAnchors(sourceId: string): ClaimAnchor[] {
      return briefs
        .filter((record) => record.sourceId === sourceId)
        .flatMap((record) => record.anchors)
        .map((anchor) => structuredClone(anchor));
    },

    listBoardNodes(): BoardNode[] {
      return boardNodes
        .slice()
        .sort((a, b) => a.z - b.z || a.id.localeCompare(b.id))
        .map(cloneBoardNode);
    },

    saveBoardNodes(nodes: readonly BoardNode[]): BoardNode[] {
      for (const node of nodes) {
        const index = boardNodes.findIndex((candidate) => candidate.id === node.id);
        if (index === -1) boardNodes.push(cloneBoardNode(node));
        else boardNodes[index] = cloneBoardNode(node);
      }
      return nodes.map(cloneBoardNode);
    },

    deleteBoardNode(id: string): boolean {
      const index = boardNodes.findIndex((node) => node.id === id);
      if (index === -1) return false;
      boardNodes.splice(index, 1);

      // A group is a frame, not an owner: its children keep their place.
      for (const node of boardNodes) {
        if (node.parent === id) delete node.parent;
      }

      // SQLite will cascade this through `board_edges`; the seam mirrors it.
      for (let edgeIndex = boardEdges.length - 1; edgeIndex >= 0; edgeIndex -= 1) {
        const edge = boardEdges[edgeIndex];
        if (edge !== undefined && (edge.from === id || edge.to === id)) {
          boardEdges.splice(edgeIndex, 1);
        }
      }
      return true;
    },

    listBoardEdges(): BoardEdge[] {
      return boardEdges.map(cloneBoardEdge);
    },

    saveBoardEdges(edges: readonly BoardEdge[]): BoardEdge[] {
      for (const edge of edges) {
        const index = boardEdges.findIndex((candidate) => candidate.id === edge.id);
        if (index === -1) boardEdges.push(cloneBoardEdge(edge));
        else boardEdges[index] = cloneBoardEdge(edge);
      }
      return edges.map(cloneBoardEdge);
    },

    deleteBoardEdge(id: string): boolean {
      const index = boardEdges.findIndex((edge) => edge.id === id);
      if (index === -1) return false;
      boardEdges.splice(index, 1);
      return true;
    },

    getBoardViewport(): BoardViewport | null {
      return boardViewport === null ? null : { ...boardViewport };
    },

    saveBoardViewport(viewport: BoardViewport): BoardViewport {
      boardViewport = { ...viewport };
      return { ...boardViewport };
    },
  };
}

/**
 * The app's single repository instance for the browser build. Features must not
 * construct their own repositories, or their writes would diverge.
 */
export const repository: Repository = createMemoryRepository();
