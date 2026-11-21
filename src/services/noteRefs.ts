/**
 * Note references and source backlinks (TASKS M3-05, M3-06, M3-08).
 *
 * Desktop: `note_refs_sync` reconciles a note's refs from its Markdown,
 * `note_refs_list` reads them back, `passage_ref_save` stores an unresolved
 * passage, and `backlinks_for_source` answers the inspector and reader rails.
 * Every response is parsed against `src/services/contracts.ts`.
 *
 * Browser: there is no SQLite, so the same records are derived on demand from
 * the shared in-memory repository with the pure functions in
 * `src/lib/anchor/noteRef.ts`. A saved passage quote is kept in a module-level
 * overlay, which is the browser's stand-in for the persisted row. Nothing is
 * stored that the note body could not reproduce, so the two paths do not drift.
 *
 * Passage resolution is deliberately split: both paths persist a row with no
 * page and no anchor until the renderer resolves it (M3-01 has not shipped), so
 * the reader shows a pending state instead of a fake jump.
 */

import { repository } from '../db/memory';
import {
  backlinkRowsForSource,
  noteRefId,
  noteRefSourceFor,
  refsFromNoteBody,
  type BacklinkRow,
  type NoteRef,
  type NoteRefSource,
  type NoteRefsForNote,
} from '../lib/anchor/noteRef';
import type { Note } from '../lib/db/types';
import {
  IpcError,
  backlinksForSourcePayloadSchema,
  noteRefsGetPayloadSchema,
  noteRefsListPayloadSchema,
  noteRefsSyncPayloadSchema,
  passageRefSavePayloadSchema,
  type BacklinkRowRecord,
  type BacklinksForSourceResult,
  type NoteRefRecord,
  type NoteRefResult,
  type NoteRefsListPayload,
  type NoteRefsListResult,
  type NoteRefsSyncPayload,
  type PassageRefSavePayload,
} from './contracts';
import { invoke, isTauriRuntime } from './ipc';
import { listSources } from './sources';

/** Saved passage quotes for the browser build, keyed by derived ref id. */
const browserPassageQuotes = new Map<string, string>();

/** Restores the browser overlay; tests call this between cases. */
export function resetBrowserNoteRefs(): void {
  browserPassageQuotes.clear();
}

function browserSources(): NoteRefSource[] {
  return repository.listSources().map(noteRefSourceFor);
}

function toRecord(ref: NoteRef): NoteRefRecord {
  return {
    id: ref.id,
    noteId: ref.noteId,
    sourceId: ref.sourceId,
    citeKey: ref.citeKey,
    locator: ref.locator ?? null,
    quote: ref.quote ?? null,
    page: null,
    anchorId: null,
    createdAt: new Date().toISOString(),
  };
}

function withBrowserQuote(record: NoteRefRecord): NoteRefRecord {
  const quote = browserPassageQuotes.get(record.id);
  return quote === undefined ? record : { ...record, quote };
}

function derivedRefs(noteId: string, body: string, sources: readonly NoteRefSource[]): NoteRef[] {
  return refsFromNoteBody(body, sources, noteId);
}

function browserRecords(noteId: string, body: string, sources: readonly NoteRefSource[]) {
  return derivedRefs(noteId, body, sources).map(toRecord).map(withBrowserQuote);
}

function browserNote(noteId: string): Note {
  const note = repository.getNote(noteId);
  if (note === undefined) {
    throw new IpcError({
      code: 'E_NOT_FOUND',
      message: `No note with id ${noteId}.`,
    });
  }
  return note;
}

function validationError(
  message: string,
  issues: readonly { path: PropertyKey[]; code: string }[],
) {
  return new IpcError({
    code: 'E_VALIDATION',
    message,
    details: {
      issues: issues.map((issue) => ({ path: issue.path.join('.'), code: issue.code })),
    },
  });
}

function parseSyncPayload(input: unknown): NoteRefsSyncPayload {
  const parsed = noteRefsSyncPayloadSchema.safeParse(input);
  if (!parsed.success) {
    throw validationError('The note references could not be synced.', parsed.error.issues);
  }
  return parsed.data;
}

function parseListPayload(input: unknown): NoteRefsListPayload {
  const parsed = noteRefsListPayloadSchema.safeParse(input);
  if (!parsed.success) {
    throw validationError('A note id is required.', parsed.error.issues);
  }
  return parsed.data;
}

function parseGetPayload(input: unknown): { id: string } {
  const parsed = noteRefsGetPayloadSchema.safeParse(input);
  if (!parsed.success) {
    throw validationError('A note reference id is required.', parsed.error.issues);
  }
  return parsed.data;
}

function parsePassagePayload(input: unknown): PassageRefSavePayload {
  const parsed = passageRefSavePayloadSchema.safeParse(input);
  if (!parsed.success) {
    throw validationError('The passage reference could not be saved.', parsed.error.issues);
  }
  return parsed.data;
}

function parseBacklinksPayload(input: unknown): { sourceId: string } {
  const parsed = backlinksForSourcePayloadSchema.safeParse(input);
  if (!parsed.success) {
    throw validationError('A source id is required.', parsed.error.issues);
  }
  return parsed.data;
}

/**
 * Replaces one note's refs with those its body currently cites.
 *
 * The body is parsed here with the same pure function the browser fallback
 * uses; `citeKeys` lets Rust skip markers the library does not know.
 */
export async function syncNoteRefs(
  noteId: string,
  body: string,
  sources: readonly NoteRefSource[],
): Promise<NoteRefRecord[]> {
  const refs = derivedRefs(noteId, body, sources);
  const payload = parseSyncPayload({
    noteId,
    body,
    citeKeys: [...new Set(refs.map((ref) => ref.citeKey))],
  });

  if (!isTauriRuntime()) {
    const note = browserNote(payload.noteId);
    return browserRecords(note.id, payload.body, sources);
  }

  const result = await invoke<NoteRefsListResult>('note_refs_sync', payload);
  return result.refs;
}

/** Every ref of one note, oldest first. */
export async function listNoteRefs(
  noteId: string,
  sources?: readonly NoteRefSource[],
): Promise<NoteRefRecord[]> {
  const payload = parseListPayload({ noteId });

  if (!isTauriRuntime()) {
    const note = browserNote(payload.noteId);
    return browserRecords(note.id, note.body, sources ?? browserSources());
  }

  const result = await invoke<NoteRefsListResult>('note_refs_list', payload);
  return result.refs;
}

/** One ref by id; the reader's `?ref=` deep link uses it to find its note. */
export async function getNoteRef(id: string): Promise<NoteRefRecord> {
  const payload = parseGetPayload({ id });

  if (!isTauriRuntime()) {
    const sources = browserSources();
    for (const note of repository.listNotes()) {
      const found = browserRecords(note.id, note.body, sources).find(
        (record) => record.id === payload.id,
      );
      if (found !== undefined) return found;
    }
    throw new IpcError({
      code: 'E_NOT_FOUND',
      message: `No note reference with id ${payload.id}.`,
    });
  }

  const result = await invoke<NoteRefResult>('note_refs_get', payload);
  return result.noteRef;
}

/**
 * Saves one passage citation. The row stays unresolved (no page, no anchor);
 * the reader shows a pending state until the renderer can resolve it.
 */
export async function savePassageRef(input: {
  noteId: string;
  sourceId: string;
  quote: string;
  locator?: string | null;
  prefix?: string;
  suffix?: string;
}): Promise<NoteRefRecord> {
  const payload = parsePassagePayload(input);

  if (!isTauriRuntime()) {
    const note = browserNote(payload.noteId);
    const sources = browserSources();
    const locator = payload.locator ?? null;
    const refs = derivedRefs(note.id, note.body, sources);
    const existing = refs.find(
      (ref) => ref.sourceId === payload.sourceId && (ref.locator ?? null) === locator,
    );

    if (existing !== undefined) {
      browserPassageQuotes.set(existing.id, payload.quote);
      return withBrowserQuote(toRecord(existing));
    }

    const source = repository.listSources().find((candidate) => candidate.id === payload.sourceId);
    if (source === undefined) {
      throw new IpcError({
        code: 'E_NOT_FOUND',
        message: `No source with id ${payload.sourceId}.`,
      });
    }

    const citeKey = noteRefSourceFor(source).citeKey;
    const created = toRecord({
      id: noteRefId(note.id, source.id, locator),
      noteId: note.id,
      sourceId: source.id,
      kind: 'passage',
      citeKey,
      ...(locator === null ? {} : { locator, quote: locator }),
    });
    browserPassageQuotes.set(created.id, payload.quote);
    return withBrowserQuote(created);
  }

  const result = await invoke<NoteRefResult>('passage_ref_save', payload);
  return result.noteRef;
}

/** Notes that reference one paper, newest first. */
export async function backlinksForSource(sourceId: string): Promise<BacklinkRowRecord[]> {
  const payload = parseBacklinksPayload({ sourceId });

  if (!isTauriRuntime()) {
    const sources = browserSources();
    const notes: NoteRefsForNote[] = repository.listNotes().map((note) => ({
      noteId: note.id,
      noteTitle: (note.title ?? '').trim().length > 0 ? note.title : 'Untitled note',
      refs: derivedRefs(note.id, note.body, sources),
    }));
    const rows: BacklinkRow[] = backlinkRowsForSource(notes, payload.sourceId);
    return rows;
  }

  const result = await invoke<BacklinksForSourceResult>('backlinks_for_source', payload);
  return result.backlinks;
}

/** The browser store's sources, exposed for the notes screen's picker list. */
export function noteRefSourcesForLibrary(): NoteRefSource[] {
  return browserSources();
}

/**
 * Every library source as a note-ref source, on both runtimes.
 *
 * The browser store can derive a cite key from the seeded source row, but the
 * desktop shell owns the real `cite_key` column: reading it through
 * `sources_list` keeps a note written in the reader attached to the imported
 * paper rather than to a demo source with the same shape.
 */
export async function loadNoteRefSources(): Promise<NoteRefSource[]> {
  if (!isTauriRuntime()) return noteRefSourcesForLibrary();

  const rows = await listSources();
  return rows.map((row) => ({ id: row.id, citeKey: row.citeKey }));
}
