/**
 * Notes: list, read, create, update, delete.
 *
 * The desktop shell owns the `notes` table; the commands are validated in
 * `src-tauri/src/commands/notes.rs` and mirrored by `src/services/contracts.ts`.
 * A plain browser has no SQLite, so the same API reads and writes the shared
 * in-memory repository that has always backed the Notes screen. The fallback
 * keeps the two behaviours aligned: ids are unique, a missing id is
 * `E_NOT_FOUND`, and `updatedAt` always moves forward so the list reorders.
 */

import type { ZodType } from 'zod';
import { repository } from '../db/memory';
import { seedNoteData } from '../db/seed';
import type { Note } from '../lib/db/types';
import {
  IpcError,
  notesCreatePayloadSchema,
  notesDeletePayloadSchema,
  notesGetPayloadSchema,
  notesListPayloadSchema,
  notesUpdatePayloadSchema,
  type NoteRecord,
  type NotesCreatePayload,
  type NotesCreateResult,
  type NotesDeleteResult,
  type NotesGetPayload,
  type NotesGetResult,
  type NotesListPayload,
  type NotesListResult,
  type NotesUpdatePayload,
  type NotesUpdateResult,
} from './contracts';
import { invoke, isTauriRuntime } from './ipc';

/** Create input; an omitted field starts empty, as a new note should. */
export interface CreateNoteInput {
  title?: string;
  body?: string;
  /** Files the new note under a project; absent leaves it unfiled. */
  projectId?: string;
}

/** Update input: the whole editable state, so a retry is idempotent. */
export interface UpdateNoteInput {
  id: string;
  title: string | null;
  body: string;
}

function parse<T>(schema: ZodType<T>, input: unknown, message: string): T {
  const parsed = schema.safeParse(input);
  if (parsed.success) {
    return parsed.data;
  }

  throw new IpcError({
    code: 'E_VALIDATION',
    message,
    details: {
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        code: issue.code,
      })),
    },
  });
}

function toRecord(note: Note): NoteRecord {
  return {
    id: note.id,
    title: note.title,
    body: note.body,
    updatedAt: note.updatedAt,
  };
}

/**
 * Browser-side `updated_at`: strictly later than `previous`.
 *
 * Mirrors the `CASE` guard in `db::notes::update_note`, which adds one
 * millisecond when SQLite's clock has not advanced, so two autosaves in the
 * same millisecond still reorder the list.
 */
function nextTimestamp(previous: string | null): string {
  const now = Date.now();
  const previousMs = previous === null ? Number.NaN : Date.parse(previous);
  const milliseconds = Number.isNaN(previousMs) ? now : Math.max(now, previousMs + 1);
  return new Date(milliseconds).toISOString();
}

/** UUIDv7 arrives with the Rust shell; the browser fallback uses a v4 id. */
function newNoteId(): string {
  const source = globalThis.crypto;
  if (source !== undefined && typeof source.randomUUID === 'function') {
    return source.randomUUID();
  }
  return `note-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function createInBrowser(payload: NotesCreatePayload): NoteRecord {
  const note: Note = {
    id: newNoteId(),
    title: payload.title ?? '',
    body: payload.body ?? '',
    sourceIds: [],
    tags: [],
    updatedAt: new Date().toISOString(),
  };
  if (payload.projectId !== undefined) note.projectId = payload.projectId;
  repository.saveNote(note);
  return toRecord(note);
}

function updateInBrowser(payload: NotesUpdatePayload): NoteRecord {
  const existing = repository.getNote(payload.id);
  if (existing === undefined) {
    throw new IpcError({
      code: 'E_NOT_FOUND',
      message: `No note with id ${payload.id}.`,
    });
  }

  const note: Note = {
    ...existing,
    title: payload.title ?? '',
    body: payload.body,
    updatedAt: nextTimestamp(existing.updatedAt),
  };
  repository.saveNote(note);
  return toRecord(note);
}

/**
 * Lists every live note, most recently updated first. `projectId` scopes the
 * list: unfiled notes appear under every project, and a set project adds only
 * the notes filed under it. Absent is the pre-projects behaviour.
 */
export async function listNotes(projectId?: string): Promise<NoteRecord[]> {
  const input: Record<string, unknown> = {};
  if (projectId !== undefined) input.projectId = projectId;
  const payload: NotesListPayload = parse(
    notesListPayloadSchema,
    input,
    'The notes query is not valid.',
  );

  if (!isTauriRuntime()) {
    return repository
      .listNotes()
      .filter(
        (note) =>
          payload.projectId === undefined ||
          note.projectId === undefined ||
          note.projectId === null ||
          note.projectId === payload.projectId,
      )
      .map(toRecord);
  }

  const result = await invoke<NotesListResult>('notes_list', payload);
  return result.notes;
}

/**
 * Returns one note.
 *
 * @throws {IpcError} `E_VALIDATION` for a blank id, `E_NOT_FOUND` when the note
 * is missing or deleted.
 */
export async function getNote(id: string): Promise<NoteRecord> {
  const payload: NotesGetPayload = parse(notesGetPayloadSchema, { id }, 'A note id is required.');

  if (!isTauriRuntime()) {
    const note = repository.getNote(payload.id);
    if (note === undefined) {
      throw new IpcError({
        code: 'E_NOT_FOUND',
        message: `No note with id ${payload.id}.`,
      });
    }
    return toRecord(note);
  }

  const result = await invoke<NotesGetResult>('notes_get', payload);
  return result.note;
}

/**
 * Creates a note and returns the stored row.
 *
 * @throws {IpcError} `E_VALIDATION` when a field exceeds its length cap.
 */
export async function createNote(input: CreateNoteInput = {}): Promise<NoteRecord> {
  const payload = parse(
    notesCreatePayloadSchema,
    input,
    'The note could not be created from that input.',
  );

  if (!isTauriRuntime()) {
    return createInBrowser(payload);
  }

  const result = await invoke<NotesCreateResult>('notes_create', payload);
  return result.note;
}

/**
 * Saves the title and Markdown body of one note.
 *
 * @throws {IpcError} `E_VALIDATION` before sending, or `E_NOT_FOUND` when the
 * note was deleted in another window.
 */
export async function updateNote(input: UpdateNoteInput): Promise<NoteRecord> {
  const payload = parse(notesUpdatePayloadSchema, input, 'The note could not be saved.');

  if (!isTauriRuntime()) {
    return updateInBrowser(payload);
  }

  const result = await invoke<NotesUpdateResult>('notes_update', payload);
  return result.note;
}

/**
 * Soft-deletes a note. The screen defers this call for 5 s behind its undo
 * snackbar, so an undo never reaches here.
 *
 * @throws {IpcError} `E_VALIDATION` for a blank id, `E_NOT_FOUND` when the note
 * is already gone.
 */
export async function deleteNote(id: string): Promise<string> {
  const payload = parse(notesDeletePayloadSchema, { id }, 'A note id is required.');

  if (!isTauriRuntime()) {
    if (!repository.deleteNote(payload.id)) {
      throw new IpcError({
        code: 'E_NOT_FOUND',
        message: `No note with id ${payload.id}.`,
      });
    }
    return payload.id;
  }

  const result = await invoke<NotesDeleteResult>('notes_delete', payload);
  return result.id;
}

/**
 * Restores the browser store to the committed seed.
 *
 * Tests call this between cases; the desktop shell has no equivalent because
 * its data is durable. Deleting first keeps ids from being duplicated when a
 * test created notes with the seed's own ids.
 */
export function resetBrowserNotes(): void {
  for (const note of repository.listNotes()) {
    repository.deleteNote(note.id);
  }
  for (const note of seedNoteData) {
    repository.saveNote({ ...note, sourceIds: [...note.sourceIds], tags: [...note.tags] });
  }
}
