import { describe, expect, it } from 'vitest';
import { createMemoryRepository } from '../../src/db/memory';
import type { BoardEdge, BoardNode } from '../../src/lib/db/types';
import {
  createBrowserBoardStore,
  detachMissingReference,
  persistBoardChanges,
  writeBoardChanges,
  type BoardChanges,
  type BoardStore,
} from '../../src/services/board';

function node(id: string, overrides: Partial<BoardNode> = {}): BoardNode {
  return {
    id,
    kind: 'text',
    refId: null,
    x: 10,
    y: 20,
    z: 1,
    collapsed: false,
    ...overrides,
  };
}

function edge(id: string, from: string, to: string): BoardEdge {
  return { id, from, to, kind: 'related' };
}

function changes(overrides: Partial<BoardChanges> = {}): BoardChanges {
  return {
    deletedNodeIds: [],
    deletedEdgeIds: [],
    nodes: [],
    edges: [],
    viewport: null,
    ...overrides,
  };
}

describe('board persistence seam', () => {
  it('round-trips nodes, edges and a viewport through the browser store', async () => {
    const repository = createMemoryRepository({ sources: [] });
    const store = createBrowserBoardStore(repository);

    const group = node('g', {
      kind: 'group',
      z: -1,
      w: 360,
      h: 260,
      collapsed: true,
      title: 'Methods',
    });
    const text = node('t', { parent: 'g', body: 'A thought', projectId: 'prj-1' });

    await writeBoardChanges(
      store,
      changes({
        nodes: [group, text],
        edges: [edge('e-1', 'g', 't')],
        viewport: { x: 4, y: 8, zoom: 0.75 },
      }),
    );

    const loaded = await store.load();
    expect(loaded.nodes).toEqual([group, text]);
    expect(loaded.edges).toEqual([edge('e-1', 'g', 't')]);
    expect(loaded.viewport).toEqual({ x: 4, y: 8, zoom: 0.75 });
  });

  it('surfaces a failed write as a result and leaves the store untouched', async () => {
    const repository = createMemoryRepository({ sources: [] });
    const base = createBrowserBoardStore(repository);
    const failing: BoardStore = {
      ...base,
      async upsertNodes() {
        throw new Error('disk is full');
      },
    };

    const outcome = await persistBoardChanges(
      failing,
      changes({ nodes: [node('t', { body: 'Unsaved' })] }),
    );

    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error('the write must be reported as failed');
    expect(outcome.error.length).toBeGreaterThan(0);

    // The local store was not written by the failed batch, which is why the
    // hook keeps its edited layout and retries the same rows.
    expect(await base.load()).toEqual({ nodes: [], edges: [], viewport: null });
  });

  it('persists a paper card whose source is gone without the dangling reference', async () => {
    const repository = createMemoryRepository({ sources: [] });
    const store = createBrowserBoardStore(repository);

    const paper = node('p-1', {
      kind: 'paper',
      refId: 'src-gone',
      title: 'Sparse routing',
      x: 40,
      y: 60,
    });
    const saved = detachMissingReference(paper, () => false);
    expect(saved.refId).toBeNull();

    await writeBoardChanges(store, changes({ nodes: [saved] }));

    const loaded = await store.load();
    expect(loaded.nodes).toHaveLength(1);
    expect(loaded.nodes[0]).toMatchObject({
      id: 'p-1',
      kind: 'paper',
      refId: null,
      title: 'Sparse routing',
      x: 40,
      y: 60,
    });
  });

  it('deletes rows before upserting and writes nodes before edges', async () => {
    const calls: string[] = [];
    const store: BoardStore = {
      async load() {
        return { nodes: [], edges: [], viewport: null };
      },
      async upsertNodes() {
        calls.push('upsert-nodes');
        return [];
      },
      async deleteNode() {
        calls.push('delete-node');
        return true;
      },
      async upsertEdges() {
        calls.push('upsert-edges');
        return [];
      },
      async deleteEdge() {
        calls.push('delete-edge');
        return true;
      },
      async saveViewport() {
        calls.push('save-viewport');
        return { x: 0, y: 0, zoom: 1 };
      },
    };

    await writeBoardChanges(
      store,
      changes({
        deletedNodeIds: ['old-node'],
        deletedEdgeIds: ['old-edge'],
        nodes: [node('t')],
        edges: [edge('e-1', 't', 't')],
        viewport: { x: 0, y: 0, zoom: 1 },
      }),
    );

    expect(calls).toEqual([
      'delete-node',
      'delete-edge',
      'upsert-nodes',
      'upsert-edges',
      'save-viewport',
    ]);
  });
});
