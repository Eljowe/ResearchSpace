import { describe, expect, it } from 'vitest';
import { createMemoryRepository } from '../../../src/db/memory';
import type { BoardEdge, BoardNode } from '../../../src/lib/db/types';
import { moveGroupBy } from '../../../src/features/board/boardModel';

function node(id: string, overrides: Partial<BoardNode> = {}): BoardNode {
  return {
    id,
    kind: 'paper',
    refId: null,
    x: 0,
    y: 0,
    z: 1,
    collapsed: false,
    ...overrides,
  };
}

function edge(id: string, from: string, to: string): BoardEdge {
  return { id, from, to, kind: 'related' };
}

describe('memory board repository', () => {
  it('seeds the shared fixtures with the starter layout', () => {
    const repo = createMemoryRepository();
    const nodes = repo.listBoardNodes();
    const edges = repo.listBoardEdges();

    expect(nodes).toHaveLength(4);
    expect(nodes.filter((candidate) => candidate.kind === 'paper')).toHaveLength(3);
    expect(edges).toHaveLength(3);
    expect(edges.map((candidate) => candidate.kind)).toEqual(['cites', 'extends', 'supports']);
    expect(repo.getBoardViewport()).toBeNull();
  });

  it('starts with an empty board when the caller brings its own sources', () => {
    const repo = createMemoryRepository({ sources: [] });
    expect(repo.listBoardNodes()).toEqual([]);
    expect(repo.listBoardEdges()).toEqual([]);
  });

  it('accepts an explicit node, edge and viewport seed', () => {
    const seeded: BoardNode[] = [node('g', { kind: 'group', z: -1 })];
    const repo = createMemoryRepository({
      boardNodes: seeded,
      boardEdges: [edge('e1', 'g', 'g2')],
      boardViewport: { x: 20, y: -10, zoom: 1.5 },
    });

    expect(repo.listBoardNodes()).toEqual(seeded);
    expect(repo.listBoardEdges()).toHaveLength(1);
    expect(repo.getBoardViewport()).toEqual({ x: 20, y: -10, zoom: 1.5 });
  });

  it('treats an explicit null viewport as absent', () => {
    const repo = createMemoryRepository({ boardViewport: null });
    expect(repo.getBoardViewport()).toBeNull();
  });

  it('upserts nodes by id and lists them in z order', () => {
    const repo = createMemoryRepository({ sources: [] });

    repo.saveBoardNodes([node('b', { z: 5 }), node('a', { z: -2 })]);
    expect(repo.listBoardNodes().map((candidate) => candidate.id)).toEqual(['a', 'b']);

    repo.saveBoardNodes([{ ...node('b', { z: 5 }), title: 'renamed' }]);
    const nodes = repo.listBoardNodes();
    expect(nodes).toHaveLength(2);
    expect(nodes.find((candidate) => candidate.id === 'b')?.title).toBe('renamed');
  });

  it('does not hand out internal node or edge objects', () => {
    const repo = createMemoryRepository({ sources: [] });
    repo.saveBoardNodes([node('a')]);
    repo.saveBoardEdges([edge('e1', 'a', 'b')]);

    const [stored] = repo.listBoardNodes();
    if (stored !== undefined) stored.title = 'mutated';
    const [storedEdge] = repo.listBoardEdges();
    if (storedEdge !== undefined) storedEdge.kind = 'cites';

    expect(repo.listBoardNodes()[0]?.title).toBeUndefined();
    expect(repo.listBoardEdges()[0]?.kind).toBe('related');
  });

  it('persists a group drag through saveBoardNodes', () => {
    const repo = createMemoryRepository({ sources: [] });
    repo.saveBoardNodes([
      node('g', { kind: 'group', z: -1 }),
      node('p', { parent: 'g', x: 40, y: 40 }),
    ]);

    repo.saveBoardNodes(moveGroupBy(repo.listBoardNodes(), 'g', 8, 8));
    const nodes = repo.listBoardNodes();
    expect(nodes.find((candidate) => candidate.id === 'g')).toMatchObject({ x: 8, y: 8 });
    expect(nodes.find((candidate) => candidate.id === 'p')).toMatchObject({ x: 48, y: 48 });
  });

  it('deletes a node, cascades its edges and detaches its children', () => {
    const repo = createMemoryRepository({
      sources: [],
      boardNodes: [
        node('g', { kind: 'group', z: -1 }),
        node('p', { parent: 'g', x: 12, y: 34 }),
        node('q', { z: 2 }),
      ],
      boardEdges: [edge('e1', 'g', 'p'), edge('e2', 'p', 'q'), edge('e3', 'q', 'g')],
    });

    expect(repo.deleteBoardNode('g')).toBe(true);
    expect(repo.deleteBoardNode('g')).toBe(false);

    const nodes = repo.listBoardNodes();
    expect(nodes.map((candidate) => candidate.id).sort()).toEqual(['p', 'q']);
    const child = nodes.find((candidate) => candidate.id === 'p');
    expect(child?.parent).toBeUndefined();
    expect(child).toMatchObject({ x: 12, y: 34 });

    expect(repo.listBoardEdges().map((candidate) => candidate.id)).toEqual(['e2']);
  });

  it('upserts and deletes edges without touching other rows', () => {
    const repo = createMemoryRepository({ sources: [] });
    repo.saveBoardEdges([edge('e1', 'a', 'b'), edge('e2', 'b', 'c')]);

    repo.saveBoardEdges([edge('e1', 'a', 'c')]);
    expect(repo.listBoardEdges()).toEqual([
      { id: 'e1', from: 'a', to: 'c', kind: 'related' },
      { id: 'e2', from: 'b', to: 'c', kind: 'related' },
    ]);

    expect(repo.deleteBoardEdge('e2')).toBe(true);
    expect(repo.deleteBoardEdge('e2')).toBe(false);
    expect(repo.listBoardEdges().map((candidate) => candidate.id)).toEqual(['e1']);
  });

  it('round-trips the viewport without leaking the stored object', () => {
    const repo = createMemoryRepository({ sources: [] });
    const saved = repo.saveBoardViewport({ x: 4, y: 8, zoom: 0.75 });
    saved.x = 999;

    expect(repo.getBoardViewport()).toEqual({ x: 4, y: 8, zoom: 0.75 });
  });
});
