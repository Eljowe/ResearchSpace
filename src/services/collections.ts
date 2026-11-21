/**
 * Collections and their paper memberships.
 *
 * Desktop: the `collections_*` and `collection_items_*` commands own the
 * `collections` / `collection_items` tables. A plain browser has no SQLite, so
 * `browserCollections` and `browserMembers` keep the same tree in memory for
 * the session.
 *
 * Every tree rule is applied on this side before sending, using the same
 * wording as the Rust errors: 1-120 character trimmed names, unique names per
 * parent compared case-insensitively, no move into itself or a descendant, and
 * a delete that keeps papers and drops memberships (child collections included,
 * as the foreign-key cascade does).
 */

import type { ZodType } from 'zod';
import {
  COLLECTION_NAME_MAX_LENGTH,
  IpcError,
  collectionCreatePayloadSchema,
  collectionDeletePayloadSchema,
  collectionItemPayloadSchema,
  collectionItemsListPayloadSchema,
  collectionMovePayloadSchema,
  collectionRenamePayloadSchema,
  collectionsListPayloadSchema,
  type CollectionCreatePayload,
  type CollectionDeleteResult,
  type CollectionMembership,
  type CollectionMembersResult,
  type CollectionMovePayload,
  type CollectionRecord,
  type CollectionRenamePayload,
  type CollectionResult,
  type CollectionsListResult,
} from './contracts';
import { invoke, isTauriRuntime } from './ipc';

/** One stored browser collection; the row shape minus its derived count. */
interface BrowserCollection {
  id: string;
  name: string;
  parentId: string | null;
  ord: number;
  createdAt: string;
  projectId: string | null;
}

/**
 * Browser fallback stores. Seam: on the desktop these maps are replaced by the
 * `collections` and `collection_items` tables behind the IPC commands.
 */
const browserCollections = new Map<string, BrowserCollection>();
const browserMembers = new Map<string, string[]>();

/** Resets the browser fallback store; tests call this between cases. */
export function resetBrowserCollections(): void {
  browserCollections.clear();
  browserMembers.clear();
}

function validationError(message: string, details?: unknown): IpcError {
  return details === undefined
    ? new IpcError({ code: 'E_VALIDATION', message })
    : new IpcError({ code: 'E_VALIDATION', message, details });
}

function notFound(id: string): IpcError {
  return new IpcError({ code: 'E_NOT_FOUND', message: `No collection with id ${id}.` });
}

function duplicateName(name: string): IpcError {
  return validationError(`A collection named "${name}" already exists here.`, { field: 'name' });
}

function cycleError(): IpcError {
  return validationError(
    'A collection cannot be moved inside itself or one of its sub-collections.',
    { field: 'parentId' },
  );
}

function parse<T>(schema: ZodType<T>, input: unknown, message: string): T {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;

  throw validationError(parsed.error.issues[0]?.message ?? message, {
    issues: parsed.error.issues.map((issue) => ({
      path: issue.path.join('.'),
      code: issue.code,
    })),
  });
}

/** Same sibling order as `db::collections::list_collections`. */
function compareCollections(left: CollectionRecord, right: CollectionRecord): number {
  if (left.ord !== right.ord) return left.ord - right.ord;

  const leftName = left.name.toLowerCase();
  const rightName = right.name.toLowerCase();
  if (leftName !== rightName) return leftName < rightName ? -1 : 1;

  if (left.id === right.id) return 0;
  return left.id < right.id ? -1 : 1;
}

function toRecord(collection: BrowserCollection): CollectionRecord {
  return {
    id: collection.id,
    name: collection.name,
    parentId: collection.parentId,
    ord: collection.ord,
    itemCount: browserMembers.get(collection.id)?.length ?? 0,
    createdAt: collection.createdAt,
  };
}

function newCollectionId(): string {
  const source = globalThis.crypto;
  if (source !== undefined && typeof source.randomUUID === 'function') {
    return source.randomUUID();
  }
  return `col-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function nextOrd(parentId: string | null): number {
  let highest = -1;
  for (const collection of browserCollections.values()) {
    if (collection.parentId === parentId && collection.ord > highest) highest = collection.ord;
  }
  return highest + 1;
}

function isSiblingNameTaken(parentId: string | null, name: string, ignoreId?: string): boolean {
  const key = name.toLowerCase();
  for (const collection of browserCollections.values()) {
    if (collection.id === ignoreId) continue;
    if (collection.parentId !== parentId) continue;
    if (collection.name.toLowerCase() === key) return true;
  }
  return false;
}

/** True when `candidateId` is `ancestorId` or sits below it in the browser tree. */
function isDescendantInBrowser(candidateId: string, ancestorId: string): boolean {
  const seen = new Set<string>();
  let current: string | null = candidateId;

  while (current !== null) {
    if (current === ancestorId) return true;
    if (seen.has(current)) return false;

    seen.add(current);
    current = browserCollections.get(current)?.parentId ?? null;
  }

  return false;
}

function subtreeIdsInBrowser(rootId: string): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const queue = [rootId];

  while (queue.length > 0) {
    const id = queue.shift();
    if (id === undefined || seen.has(id)) continue;

    seen.add(id);
    ids.push(id);
    for (const collection of browserCollections.values()) {
      if (collection.parentId === id) queue.push(collection.id);
    }
  }

  return ids;
}

function requireBrowserCollection(id: string): BrowserCollection {
  const collection = browserCollections.get(id);
  if (collection === undefined) throw notFound(id);
  return collection;
}

/** Lists every collection with its membership count. `projectId` scopes the
 * tree: unfiled collections appear under every project, and a set project adds
 * only the collections filed under it. */
export async function listCollections(projectId?: string): Promise<CollectionRecord[]> {
  const input: Record<string, unknown> = {};
  if (projectId !== undefined) input.projectId = projectId;
  const payload = parse(collectionsListPayloadSchema, input, 'The collections query is not valid.');

  if (!isTauriRuntime()) {
    return [...browserCollections.values()]
      .filter(
        (collection) =>
          payload.projectId === undefined ||
          collection.projectId === null ||
          collection.projectId === payload.projectId,
      )
      .map(toRecord)
      .sort(compareCollections);
  }

  const result = await invoke<CollectionsListResult>('collections_list', payload);
  return result.collections;
}

/**
 * Creates a collection under `parentId`, or at the root when it is null.
 *
 * @throws {IpcError} `E_VALIDATION` for a bad or duplicate name,
 * `E_NOT_FOUND` for a missing parent.
 */
export async function createCollection(input: CollectionCreatePayload): Promise<CollectionRecord> {
  const payload = parse(
    collectionCreatePayloadSchema,
    input,
    `A collection name is limited to ${COLLECTION_NAME_MAX_LENGTH} characters.`,
  );

  if (isTauriRuntime()) {
    const result = await invoke<CollectionResult>('collections_create', payload);
    return result.collection;
  }

  if (payload.parentId !== null && !browserCollections.has(payload.parentId)) {
    throw notFound(payload.parentId);
  }
  if (isSiblingNameTaken(payload.parentId, payload.name)) {
    throw duplicateName(payload.name);
  }

  const collection: BrowserCollection = {
    id: newCollectionId(),
    name: payload.name,
    parentId: payload.parentId,
    ord: nextOrd(payload.parentId),
    createdAt: new Date().toISOString(),
    projectId: payload.projectId ?? null,
  };
  browserCollections.set(collection.id, collection);
  browserMembers.set(collection.id, []);
  return toRecord(collection);
}

/** Renames one collection, keeping its parent and position. */
export async function renameCollection(input: CollectionRenamePayload): Promise<CollectionRecord> {
  const payload = parse(
    collectionRenamePayloadSchema,
    input,
    'The collection could not be renamed.',
  );

  if (isTauriRuntime()) {
    const result = await invoke<CollectionResult>('collections_rename', payload);
    return result.collection;
  }

  const collection = requireBrowserCollection(payload.id);
  if (isSiblingNameTaken(collection.parentId, payload.name, collection.id)) {
    throw duplicateName(payload.name);
  }

  const renamed: BrowserCollection = { ...collection, name: payload.name };
  browserCollections.set(renamed.id, renamed);
  return toRecord(renamed);
}

/**
 * Moves one collection under `parentId`, or to the root when it is null.
 *
 * @throws {IpcError} `E_NOT_FOUND` for a missing collection or parent,
 * `E_VALIDATION` for a cycle or a duplicate name at the destination.
 */
export async function moveCollection(input: CollectionMovePayload): Promise<CollectionRecord> {
  const payload = parse(collectionMovePayloadSchema, input, 'The collection could not be moved.');

  if (isTauriRuntime()) {
    const result = await invoke<CollectionResult>('collections_move', payload);
    return result.collection;
  }

  const collection = requireBrowserCollection(payload.id);
  if (payload.parentId !== null) {
    if (!browserCollections.has(payload.parentId)) throw notFound(payload.parentId);
    if (isDescendantInBrowser(payload.parentId, collection.id)) throw cycleError();
  }
  if (isSiblingNameTaken(payload.parentId, collection.name, collection.id)) {
    throw duplicateName(collection.name);
  }

  const moved: BrowserCollection = {
    ...collection,
    parentId: payload.parentId,
    ord: nextOrd(payload.parentId),
  };
  browserCollections.set(moved.id, moved);
  return toRecord(moved);
}

/**
 * Deletes a collection; every paper stays in the library.
 *
 * The browser store mirrors the FK cascade: child collections and their
 * memberships go too, and `removedItems` counts only the deleted collection's
 * own memberships.
 */
export async function deleteCollection(id: string): Promise<CollectionDeleteResult> {
  const payload = parse(collectionDeletePayloadSchema, { id }, 'A collection id is required.');

  if (isTauriRuntime()) {
    return invoke<CollectionDeleteResult>('collections_delete', payload);
  }

  const collection = requireBrowserCollection(payload.id);
  const removedItems = browserMembers.get(collection.id)?.length ?? 0;

  for (const subtreeId of subtreeIdsInBrowser(collection.id)) {
    browserCollections.delete(subtreeId);
    browserMembers.delete(subtreeId);
  }

  return { id: collection.id, removedItems };
}

/**
 * Adds one paper to a collection. Adding twice is a no-op, as in SQLite.
 *
 * @throws {IpcError} `E_NOT_FOUND` for a missing collection, `E_VALIDATION`
 * for a blank id.
 */
export async function addCollectionItem(
  collectionId: string,
  sourceId: string,
): Promise<CollectionMembership> {
  const payload = parse(
    collectionItemPayloadSchema,
    { collectionId, sourceId },
    'The paper could not be added to the collection.',
  );

  if (isTauriRuntime()) {
    return invoke<CollectionMembership>('collection_items_add', payload);
  }

  requireBrowserCollection(payload.collectionId);
  const members = browserMembers.get(payload.collectionId) ?? [];
  if (!members.includes(payload.sourceId)) {
    members.push(payload.sourceId);
    browserMembers.set(payload.collectionId, members);
  }

  return {
    collectionId: payload.collectionId,
    sourceId: payload.sourceId,
    memberCount: members.length,
  };
}

/** Removes one paper from a collection; an absent membership is a no-op. */
export async function removeCollectionItem(
  collectionId: string,
  sourceId: string,
): Promise<CollectionMembership> {
  const payload = parse(
    collectionItemPayloadSchema,
    { collectionId, sourceId },
    'The paper could not be removed from the collection.',
  );

  if (isTauriRuntime()) {
    return invoke<CollectionMembership>('collection_items_remove', payload);
  }

  requireBrowserCollection(payload.collectionId);
  const members = (browserMembers.get(payload.collectionId) ?? []).filter(
    (member) => member !== payload.sourceId,
  );
  browserMembers.set(payload.collectionId, members);

  return {
    collectionId: payload.collectionId,
    sourceId: payload.sourceId,
    memberCount: members.length,
  };
}

/** Lists the source ids in one collection, in stored order. */
export async function listCollectionMembers(collectionId: string): Promise<string[]> {
  const payload = parse(
    collectionItemsListPayloadSchema,
    { collectionId },
    'A collection id is required.',
  );

  if (isTauriRuntime()) {
    const result = await invoke<CollectionMembersResult>('collection_items_list', payload);
    return result.sourceIds;
  }

  requireBrowserCollection(payload.collectionId);
  return [...(browserMembers.get(payload.collectionId) ?? [])];
}
