/**
 * Collection tree and collection filter.
 *
 * `collections_list` returns a flat, sibling-ordered list; everything the panel
 * needs — nesting, descendant sets, valid move targets, and the paper filter —
 * is derived here so it can be unit-tested without React or SQLite.
 *
 * A paper belongs to exactly the collections whose `collection_items` rows name
 * it. Selecting a collection filters to its whole subtree: a nested collection
 * is part of its parent's scope, which is what a folder tree implies.
 */

import type { CollectionRecord } from '../../services/contracts';

/**
 * What the panel asks the library to show, and where a paper may be filed.
 *
 * The view and the filing target are independent: after All papers the view is
 * unfiltered, but the last-targeted collection stays available so a paper can
 * be filed from the full list. `memberIds` always describes the target.
 */
export interface CollectionFilter {
  /** View: the selected collection, or null for All papers. */
  collectionId: string | null;
  /** Every paper in the selected collection and its children; null for All papers. */
  sourceIds: ReadonlySet<string> | null;
  /** The selected collection's name, for export; null for All papers. */
  collectionName: string | null;
  /** The collection a row or inspector control files into; survives All papers. */
  targetId: string | null;
  targetName: string | null;
  /** The filing target's own members, for row and inspector controls. */
  memberIds: ReadonlySet<string>;
}

export interface CollectionTreeNode {
  record: CollectionRecord;
  children: CollectionTreeNode[];
  /** 0 for a root. */
  depth: number;
}

/** Sibling order: `ord`, then case-insensitive name, then id for stability. */
function compareCollections(left: CollectionRecord, right: CollectionRecord): number {
  if (left.ord !== right.ord) return left.ord - right.ord;

  const leftName = left.name.toLowerCase();
  const rightName = right.name.toLowerCase();
  if (leftName !== rightName) return leftName < rightName ? -1 : 1;

  if (left.id === right.id) return 0;
  return left.id < right.id ? -1 : 1;
}

/**
 * Builds the visible tree. A collection whose parent is missing is shown as a
 * root, and a parent cycle (which the move guard prevents) is broken by
 * attaching the leftover records as roots rather than dropping them.
 */
export function buildCollectionTree(records: readonly CollectionRecord[]): CollectionTreeNode[] {
  const byId = new Map(records.map((record) => [record.id, record] as const));
  const childrenOf = new Map<string | null, CollectionRecord[]>();

  for (const record of records) {
    const parent = record.parentId !== null && byId.has(record.parentId) ? record.parentId : null;
    const siblings = childrenOf.get(parent);
    if (siblings === undefined) childrenOf.set(parent, [record]);
    else siblings.push(record);
  }

  const visited = new Set<string>();

  const build = (record: CollectionRecord, depth: number): CollectionTreeNode => {
    visited.add(record.id);
    const children = (childrenOf.get(record.id) ?? [])
      .filter((child) => !visited.has(child.id))
      .sort(compareCollections)
      .map((child) => build(child, depth + 1));

    return { record, children, depth };
  };

  const roots = (childrenOf.get(null) ?? []).slice().sort(compareCollections);
  const tree = roots.map((record) => build(record, 0));

  for (const record of records) {
    if (!visited.has(record.id)) tree.push(build(record, 0));
  }

  return tree;
}

/** `rootId` plus every collection below it, breadth-first. */
export function collectSubtreeIds(records: readonly CollectionRecord[], rootId: string): string[] {
  const childrenOf = new Map<string, string[]>();
  for (const record of records) {
    if (record.parentId === null) continue;
    const siblings = childrenOf.get(record.parentId);
    if (siblings === undefined) childrenOf.set(record.parentId, [record.id]);
    else siblings.push(record.id);
  }

  const ids: string[] = [];
  const seen = new Set<string>();
  const queue = [rootId];

  while (queue.length > 0) {
    const id = queue.shift();
    if (id === undefined || seen.has(id)) continue;

    seen.add(id);
    ids.push(id);
    queue.push(...(childrenOf.get(id) ?? []));
  }

  return ids;
}

/** True when `candidateId` is `ancestorId` or sits below it. */
export function isDescendant(
  records: readonly CollectionRecord[],
  candidateId: string,
  ancestorId: string,
): boolean {
  const parentOf = new Map(records.map((record) => [record.id, record.parentId] as const));
  const seen = new Set<string>();
  let current: string | null = candidateId;

  while (current !== null) {
    if (current === ancestorId) return true;
    if (seen.has(current)) return false;

    seen.add(current);
    current = parentOf.get(current) ?? null;
  }

  return false;
}

/**
 * Collections that may become the parent of `id`: everything except itself and
 * its descendants. Sorted for a stable `<select>`.
 */
export function moveTargets(records: readonly CollectionRecord[], id: string): CollectionRecord[] {
  return records
    .filter((record) => record.id !== id && !isDescendant(records, record.id, id))
    .slice()
    .sort(compareCollections);
}

/** Union of the member lists of `subtreeIds`. */
export function membersOfSubtree(
  subtreeIds: readonly string[],
  members: ReadonlyMap<string, readonly string[]>,
): Set<string> {
  const union = new Set<string>();
  for (const id of subtreeIds) {
    for (const sourceId of members.get(id) ?? []) union.add(sourceId);
  }
  return union;
}

export interface CollectionFilterInput {
  /** The collection whose papers the table shows; null for All papers. */
  selectedId: string | null;
  /** The collection a paper is filed into; it outlives the view. */
  targetId: string | null;
  collections: readonly CollectionRecord[];
  members: ReadonlyMap<string, readonly string[]>;
}

/**
 * Builds the callback payload. The view (`collectionId`/`sourceIds`) follows the
 * selection, while the filing target and its own members survive "All papers",
 * so the row and inspector controls never disappear just because the user
 * stepped back to the full list.
 */
export function collectionFilterFor(input: CollectionFilterInput): CollectionFilter {
  const { selectedId, targetId, collections, members } = input;
  const selected =
    selectedId === null ? undefined : collections.find((record) => record.id === selectedId);
  const target =
    targetId === null ? undefined : collections.find((record) => record.id === targetId);

  const targetFields = {
    targetId: target?.id ?? null,
    targetName: target?.name ?? null,
    memberIds: new Set(target === undefined ? [] : (members.get(target.id) ?? [])),
  };

  if (selectedId === null) {
    return {
      collectionId: null,
      sourceIds: null,
      collectionName: null,
      ...targetFields,
    };
  }

  return {
    collectionId: selectedId,
    sourceIds: membersOfSubtree(collectSubtreeIds(collections, selectedId), members),
    collectionName: selected?.name ?? null,
    ...targetFields,
  };
}

/**
 * Filters papers to a membership set. `null` means "All papers" and keeps
 * everything.
 */
export function filterByMembership<T extends { id: string }>(
  items: readonly T[],
  memberIds: ReadonlySet<string> | null,
): T[] {
  if (memberIds === null) return [...items];
  return items.filter((item) => memberIds.has(item.id));
}

/** Distinct papers across a membership map; used for the root count. */
export function uniqueMemberCount(members: ReadonlyMap<string, readonly string[]>): number {
  return membersOfSubtree([...members.keys()], members).size;
}

/** The write a membership toggle needs for one paper. */
export type MembershipIntent = 'add' | 'remove';

/** What clicking a membership control must do: remove a member, add a stranger. */
export function membershipIntent(
  memberIds: ReadonlySet<string>,
  sourceId: string,
): MembershipIntent {
  return memberIds.has(sourceId) ? 'remove' : 'add';
}

/**
 * The honest line after a membership write. The service dedupes a repeated add,
 * so an add that leaves the count unchanged was already there and says so
 * instead of claiming a second copy.
 */
export function membershipNotice(
  intent: MembershipIntent,
  collectionName: string,
  before: number,
  after: number,
): string {
  if (intent === 'add') {
    return after > before ? `Added to "${collectionName}".` : `Already in "${collectionName}".`;
  }
  return `Removed from "${collectionName}".`;
}
