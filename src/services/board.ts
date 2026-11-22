/**
 * Board persistence seam.
 *
 * Desktop: `board_state_get` and the five write commands own `board_nodes`,
 * `board_edges` and the single `board_view` row. Browser: the shared in-memory
 * repository is the same store the board has always used, so `npm run dev` and
 * the e2e specs keep their seeded layout without a SQLite backend.
 *
 * The board loads once per screen mount. Writes are split by the caller:
 * positions and text bodies debounce, while add/delete and relations flush.
 * `persistBoardChanges` turns a failed write into a result instead of letting it
 * disappear, so the hook can keep the edited layout and show the notice.
 */

import { repository as memoryRepository } from '../db/memory';
import { messageFor } from '../lib/errors';
import type { BoardEdge, BoardNode, BoardViewport, Repository } from '../lib/db/types';
import {
  boardDeletePayloadSchema,
  boardEdgeInputSchema,
  boardEdgesUpsertPayloadSchema,
  boardNodeInputSchema,
  boardNodesUpsertPayloadSchema,
  boardViewportWritePayloadSchema,
  type BoardDeleteResult,
  type BoardEdgeRecord,
  type BoardEdgesUpsertResult,
  type BoardNodeRecord,
  type BoardNodesUpsertResult,
  type BoardStateGetResult,
  type BoardViewportWriteResult,
} from './contracts';
import { invoke, isTauriRuntime } from './ipc';

/** The complete board a mount needs. */
export interface BoardState {
  nodes: BoardNode[];
  edges: BoardEdge[];
  viewport: BoardViewport | null;
}

/** One persistence batch, already filtered to what changed. */
export interface BoardChanges {
  deletedNodeIds: readonly string[];
  deletedEdgeIds: readonly string[];
  nodes: readonly BoardNode[];
  edges: readonly BoardEdge[];
  viewport: BoardViewport | null;
}

/** Where the board lives for the current runtime. */
export interface BoardStore {
  load(): Promise<BoardState>;
  upsertNodes(nodes: readonly BoardNode[]): Promise<BoardNode[]>;
  deleteNode(id: string): Promise<boolean>;
  upsertEdges(edges: readonly BoardEdge[]): Promise<BoardEdge[]>;
  deleteEdge(id: string): Promise<boolean>;
  saveViewport(viewport: BoardViewport): Promise<BoardViewport>;
}

/** A write result: `ok: false` carries the sentence the notice shows. */
export type BoardWriteOutcome = { ok: true } | { ok: false; error: string };

/**
 * Drops a dead paper/note reference before a write.
 *
 * The card keeps its kind, position and snapshot title, but no longer carries a
 * foreign key to a row that is gone. The in-memory node is untouched, so the
 * "Missing" placeholder stays on screen until the next load.
 */
export function detachMissingReference(
  node: BoardNode,
  refExists?: (node: BoardNode) => boolean,
): BoardNode {
  if (refExists === undefined) return node;
  if (node.kind !== 'paper' && node.kind !== 'note') return node;
  if (node.refId === null) return node;
  return refExists(node) ? node : { ...node, refId: null };
}

function recordToNode(record: BoardNodeRecord): BoardNode {
  const node: BoardNode = {
    id: record.id,
    kind: record.kind,
    refId: record.refId,
    x: record.x,
    y: record.y,
    w: record.w,
    h: record.h,
    z: record.z,
    collapsed: record.collapsed,
  };
  if (record.parent !== null) node.parent = record.parent;
  if (record.title !== null) node.title = record.title;
  if (record.body !== null) node.body = record.body;
  if (record.projectId !== null) node.projectId = record.projectId;
  return node;
}

function recordToEdge(record: BoardEdgeRecord): BoardEdge {
  const edge: BoardEdge = {
    id: record.id,
    from: record.from,
    to: record.to,
    kind: record.kind,
  };
  if (record.label !== null) edge.label = record.label;
  return edge;
}

/** Domain node -> validated IPC input. Absent optional fields stay absent. */
function nodeToInput(node: BoardNode): unknown {
  const input: Record<string, unknown> = {
    id: node.id,
    kind: node.kind,
    refId: node.refId,
    x: node.x,
    y: node.y,
    z: node.z,
    collapsed: node.collapsed,
    parent: node.parent ?? null,
    title: node.title ?? null,
    body: node.body ?? null,
    projectId: node.projectId ?? null,
  };
  if (node.w !== undefined) input.w = node.w;
  if (node.h !== undefined) input.h = node.h;
  return boardNodeInputSchema.parse(input);
}

function edgeToInput(edge: BoardEdge): unknown {
  return boardEdgeInputSchema.parse({
    id: edge.id,
    from: edge.from,
    to: edge.to,
    kind: edge.kind,
    label: edge.label ?? null,
  });
}

/** Browser build: the in-memory repository, wrapped in the same async seam. */
export function createBrowserBoardStore(repository: Repository = memoryRepository): BoardStore {
  return {
    async load() {
      return {
        nodes: repository.listBoardNodes(),
        edges: repository.listBoardEdges(),
        viewport: repository.getBoardViewport(),
      };
    },

    async upsertNodes(nodes) {
      return repository.saveBoardNodes(nodes);
    },

    async deleteNode(id) {
      return repository.deleteBoardNode(id);
    },

    async upsertEdges(edges) {
      return repository.saveBoardEdges(edges);
    },

    async deleteEdge(id) {
      return repository.deleteBoardEdge(id);
    },

    async saveViewport(viewport) {
      return repository.saveBoardViewport(viewport);
    },
  };
}

/** Desktop build: the typed commands; every payload is zod-checked. */
export function createTauriBoardStore(): BoardStore {
  return {
    async load() {
      const result = await invoke<BoardStateGetResult>('board_state_get');
      return {
        nodes: result.nodes.map(recordToNode),
        edges: result.edges.map(recordToEdge),
        viewport: result.viewport,
      };
    },

    async upsertNodes(nodes) {
      const payload = boardNodesUpsertPayloadSchema.parse({
        nodes: nodes.map(nodeToInput),
      });
      const result = await invoke<BoardNodesUpsertResult>('board_nodes_upsert', payload);
      return result.nodes.map(recordToNode);
    },

    async deleteNode(id) {
      const payload = boardDeletePayloadSchema.parse({ id });
      const result = await invoke<BoardDeleteResult>('board_node_delete', payload);
      return result.removed;
    },

    async upsertEdges(edges) {
      const payload = boardEdgesUpsertPayloadSchema.parse({
        edges: edges.map(edgeToInput),
      });
      const result = await invoke<BoardEdgesUpsertResult>('board_edges_upsert', payload);
      return result.edges.map(recordToEdge);
    },

    async deleteEdge(id) {
      const payload = boardDeletePayloadSchema.parse({ id });
      const result = await invoke<BoardDeleteResult>('board_edge_delete', payload);
      return result.removed;
    },

    async saveViewport(viewport) {
      const payload = boardViewportWritePayloadSchema.parse({ viewport });
      const result = await invoke<BoardViewportWriteResult>('board_viewport_write', payload);
      return result.viewport;
    },
  };
}

/** Picks the store for the runtime; browser mode keeps the memory seam. */
export function createBoardStore(): BoardStore {
  return isTauriRuntime() ? createTauriBoardStore() : createBrowserBoardStore();
}

/**
 * Writes one batch in dependency order: nodes (and their deletes) before edges,
 * so an edge never references a node the same batch has not stored yet.
 */
export async function writeBoardChanges(store: BoardStore, changes: BoardChanges): Promise<void> {
  for (const id of changes.deletedNodeIds) await store.deleteNode(id);
  for (const id of changes.deletedEdgeIds) await store.deleteEdge(id);
  if (changes.nodes.length > 0) await store.upsertNodes(changes.nodes);
  if (changes.edges.length > 0) await store.upsertEdges(changes.edges);
  if (changes.viewport !== null) await store.saveViewport(changes.viewport);
}

/**
 * Writes one batch and reports a failure instead of swallowing it.
 *
 * The hook keeps its dirty sets on `ok: false`, so `retry` can try the same
 * rows again and the user's layout stays on screen.
 */
export async function persistBoardChanges(
  store: BoardStore,
  changes: BoardChanges,
): Promise<BoardWriteOutcome> {
  try {
    await writeBoardChanges(store, changes);
    return { ok: true };
  } catch (caught) {
    return { ok: false, error: messageFor(caught) };
  }
}
