import type { Annotation, Note, Repository, Source } from '../lib/db/types';
import { seedAnnotationData, seedLibrary, seedNoteData } from './seed';

export interface MemorySeed {
  sources?: Source[];
  notes?: Note[];
  annotations?: Annotation[];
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

/**
 * Synchronous in-memory repository. Seed defaults to the shared library
 * fixtures so every route sees the same six sources and two notes.
 */
export function createMemoryRepository(seed: MemorySeed = {}): Repository {
  const sources: Source[] = (seed.sources ?? seedLibrary).map(cloneSource);
  const notes: Note[] = (seed.notes ?? seedNoteData).map(cloneNote);
  const annotations: Annotation[] = (seed.annotations ?? seedAnnotationData).map(cloneAnnotation);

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
  };
}

/**
 * The app's single repository instance for the browser build. Features must not
 * construct their own repositories, or their writes would diverge.
 */
export const repository: Repository = createMemoryRepository();
