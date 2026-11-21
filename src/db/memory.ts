import type {
  Annotation,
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
}

function cloneSource(source: Source): Source {
  return { ...source, authors: [...source.authors], tags: [...source.tags] };
}

function cloneNote(note: Note): Note {
  return { ...note, sourceIds: [...note.sourceIds], tags: [...note.tags] };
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
  const sources: Source[] = (seed.sources ?? seedLibrary).map(cloneSource);
  const notes: Note[] = (seed.notes ?? seedNoteData).map(cloneNote);
  const annotations: Annotation[] = (seed.annotations ?? seedAnnotationData).map(cloneAnnotation);
  const briefs: BriefRecord[] = (seed.briefs ?? []).map(cloneBriefRecord);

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
  };
}

/**
 * The app's single repository instance for the browser build. Features must not
 * construct their own repositories, or their writes would diverge.
 */
export const repository: Repository = createMemoryRepository();
