import { describe, expect, it } from 'vitest';
import {
  BOARD_EDGE_KINDS,
  BOARD_EDGE_LABELS,
  BOARD_NODE_LABELS,
  DEFAULT_BOARD_VIEWPORT,
  MAX_BOARD_ZOOM,
  MIN_BOARD_ZOOM,
  NUDGE_STEP,
  canConnect,
  childNodes,
  clampBoardZoom,
  decodeBoardViewport,
  edgesAfterNodeRemoval,
  encodeBoardViewport,
  filterBoardCandidates,
  findNodeByRef,
  groupZ,
  hiddenNodeIds,
  isBoardEdgeKind,
  isBoardNodeKind,
  isNudgeKey,
  isPlaceholderNode,
  moveGroupBy,
  nextZ,
  normalizeBoardViewport,
  nudgePosition,
  planAddNode,
  removeNodeFromBoard,
  viewportCenterPosition,
  visualOrder,
  type BoardCandidate,
  type NewBoardNode,
} from '../../../src/features/board/boardModel';
import type { BoardEdge, BoardNode } from '../../../src/lib/db/types';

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
  return { id, from, to, kind: 'cites' };
}

describe('relation kinds', () => {
  it('lists the five relation kinds in UX order with labels', () => {
    expect(BOARD_EDGE_KINDS).toEqual(['cites', 'extends', 'supports', 'contradicts', 'related']);
    expect(BOARD_EDGE_KINDS.map((kind) => BOARD_EDGE_LABELS[kind])).toEqual([
      'Cites',
      'Extends',
      'Supports',
      'Contradicts',
      'Related',
    ]);
    expect(BOARD_NODE_LABELS).toEqual({
      paper: 'Paper',
      note: 'Note',
      text: 'Text',
      group: 'Group',
    });
  });

  it.each([
    { label: 'a relation kind', value: 'extends', expected: true },
    { label: 'an unknown relation', value: 'refutes', expected: false },
    { label: 'a node kind', value: 'group', expected: true },
    { label: 'a non-string', value: 3, expected: false },
  ])('validates $label', ({ value, expected }) => {
    expect(isBoardEdgeKind(value) || isBoardNodeKind(value)).toBe(expected);
  });

  it('keeps the kind predicates apart', () => {
    expect(isBoardEdgeKind('related')).toBe(true);
    expect(isBoardEdgeKind('paper')).toBe(false);
    expect(isBoardNodeKind('text')).toBe(true);
    expect(isBoardNodeKind('cites')).toBe(false);
  });
});

describe('canConnect', () => {
  const existing: BoardEdge[] = [edge('e1', 'a', 'b')];

  it.each([
    { label: 'two fresh nodes', from: 'a', to: 'c', ok: true, reason: null },
    { label: 'the reverse direction', from: 'b', to: 'a', ok: true, reason: null },
    { label: 'a self edge', from: 'a', to: 'a', ok: false, reason: 'self' },
    { label: 'a duplicate relation', from: 'a', to: 'b', ok: false, reason: 'duplicate' },
  ])('accepts a table row: $label', ({ from, to, ok, reason }) => {
    const result = canConnect(from, to, existing);
    expect(result.ok).toBe(ok);
    if (!result.ok) expect(result.reason).toBe(reason);
  });

  it('accepts any pair on an empty board', () => {
    expect(canConnect('x', 'y', [])).toEqual({ ok: true });
  });
});

describe('nudgePosition', () => {
  it('moves one grid step in each arrow direction', () => {
    const start = { x: 100, y: 100 };
    expect(nudgePosition(start, 'ArrowUp')).toEqual({ x: 100, y: 100 - NUDGE_STEP });
    expect(nudgePosition(start, 'ArrowDown')).toEqual({ x: 100, y: 100 + NUDGE_STEP });
    expect(nudgePosition(start, 'ArrowLeft')).toEqual({ x: 100 - NUDGE_STEP, y: 100 });
    expect(nudgePosition(start, 'ArrowRight')).toEqual({ x: 100 + NUDGE_STEP, y: 100 });
  });

  it('honours a custom step and does not mutate the input', () => {
    const start = { x: 4, y: 6 };
    expect(nudgePosition(start, 'ArrowRight', 1)).toEqual({ x: 5, y: 6 });
    expect(start).toEqual({ x: 4, y: 6 });
  });

  it('recognises only the four arrow keys', () => {
    expect(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].every(isNudgeKey)).toBe(true);
    expect(isNudgeKey('Home')).toBe(false);
    expect(isNudgeKey('arrowup')).toBe(false);
  });
});

describe('adding nodes', () => {
  const nodes: BoardNode[] = [
    node('p1', { kind: 'paper', refId: 'src-001', z: 3 }),
    node('n1', { kind: 'note', refId: 'note-001', z: 4 }),
  ];

  it('focuses an existing paper instead of adding a duplicate', () => {
    const plan = planAddNode(nodes, {
      id: 'p2',
      kind: 'paper',
      refId: 'src-001',
      x: 10,
      y: 10,
    });
    expect(plan.action).toBe('focus');
    expect(plan.node.id).toBe('p1');
  });

  it('focuses an existing note instead of adding a duplicate', () => {
    const plan = planAddNode(nodes, { id: 'n2', kind: 'note', refId: 'note-001', x: 0, y: 0 });
    expect(plan).toEqual({ action: 'focus', node: nodes[1] });
  });

  it('adds a paper whose ref is not on the board yet', () => {
    const plan = planAddNode(nodes, { id: 'p2', kind: 'paper', refId: 'src-002', x: 5, y: 6 });
    expect(plan.action).toBe('add');
    expect(plan.node).toMatchObject({
      id: 'p2',
      kind: 'paper',
      refId: 'src-002',
      x: 5,
      y: 6,
      z: 5,
    });
  });

  it('adds text and group nodes without a dedupe lookup', () => {
    const textPlan = planAddNode(nodes, { id: 't1', kind: 'text', x: 1, y: 2 });
    const groupPlan = planAddNode(nodes, { id: 'g1', kind: 'group', x: 3, y: 4 });
    expect(textPlan.action).toBe('add');
    expect(groupPlan.action).toBe('add');
    expect(textPlan.node.refId).toBeNull();
    expect(textPlan.node.collapsed).toBe(false);
  });

  it('copies the optional size, parent, title and body fields', () => {
    const input: NewBoardNode = {
      id: 'g1',
      kind: 'group',
      x: 0,
      y: 0,
      z: -1,
      w: 320,
      h: 200,
      parent: 'outer',
      title: 'Frame',
      body: '',
    };
    const plan = planAddNode(nodes, input);
    expect(plan.node).toMatchObject({
      w: 320,
      h: 200,
      parent: 'outer',
      title: 'Frame',
      body: '',
      z: -1,
    });
    expect('w' in plan.node).toBe(true);
  });

  it('derives the next z above the highest node and puts groups behind content', () => {
    expect(nextZ(nodes)).toBe(5);
    expect(nextZ([])).toBe(1);
    expect(groupZ(nodes)).toBe(-1);
    expect(groupZ([])).toBe(-1);
  });

  it('finds referenced nodes and flags placeholders', () => {
    expect(findNodeByRef(nodes, 'paper', 'src-001')?.id).toBe('p1');
    expect(findNodeByRef(nodes, 'note', 'src-001')).toBeUndefined();
    expect(isPlaceholderNode(nodes[0]!, false)).toBe(true);
    expect(isPlaceholderNode(nodes[0]!, true)).toBe(false);
    expect(isPlaceholderNode(node('t1', { kind: 'text' }), false)).toBe(false);
  });
});

describe('add picker candidates', () => {
  const candidates: BoardCandidate[] = [
    {
      id: 'src-001',
      kind: 'paper',
      title: 'Attention Is All You Need',
      authors: ['Ashish Vaswani', 'Noam Shazeer'],
      year: 2017,
    },
    {
      id: 'src-002',
      kind: 'paper',
      title: 'Deep Residual Learning',
      authors: ['Kaiming He'],
      year: 2016,
    },
    { id: 'note-001', kind: 'note', title: 'Reading log', authors: [], year: null },
  ];
  const placed: BoardNode[] = [node('p1', { kind: 'paper', refId: 'src-002' })];

  it.each([
    {
      label: 'an empty query in library order',
      query: '',
      expected: ['src-001', 'src-002', 'note-001'],
    },
    {
      label: 'a whitespace-only query in library order',
      query: '   ',
      expected: ['src-001', 'src-002', 'note-001'],
    },
    { label: 'a case-insensitive title match', query: 'ATTENTION', expected: ['src-001'] },
    { label: 'a first-author match', query: 'kaiming', expected: ['src-002'] },
    { label: 'a year match', query: '2016', expected: ['src-002'] },
    { label: 'a note title match', query: 'reading', expected: ['note-001'] },
    { label: 'a co-author who is not first', query: 'shazeer', expected: [] },
    { label: 'no match', query: 'diffusion', expected: [] },
  ])('filters by $label', ({ query, expected }) => {
    const rows = filterBoardCandidates(candidates, query, placed);
    expect(rows.map((row) => row.id)).toEqual(expected);
  });

  it('keeps rows already placed and flags them instead of dropping them', () => {
    const rows = filterBoardCandidates(candidates, '', placed);
    expect(rows.map((row) => [row.id, row.onBoard])).toEqual([
      ['src-001', false],
      ['src-002', true],
      ['note-001', false],
    ]);
  });
});

describe('viewport', () => {
  it('round-trips the viewport through the versioned encoding', () => {
    const viewport = { x: 132.5, y: -48, zoom: 1.4 };
    expect(decodeBoardViewport(encodeBoardViewport(viewport))).toEqual(viewport);
  });

  it.each([
    { label: 'a missing value', raw: null },
    { label: 'an empty string', raw: '' },
    { label: 'broken JSON', raw: '{"x":1' },
    { label: 'a bare object', raw: '{}' },
    { label: 'an old version', raw: '{"version":0,"x":1,"y":2,"zoom":1}' },
    { label: 'a non-numeric x', raw: '{"version":1,"x":"1","y":2,"zoom":1}' },
    { label: 'an infinite y', raw: '{"version":1,"x":1,"y":1e400,"zoom":1}' },
    {
      label: 'a zoom past the maximum',
      raw: `{"version":1,"x":1,"y":2,"zoom":${MAX_BOARD_ZOOM + 1}}`,
    },
  ])('rejects $label', ({ raw }) => {
    expect(decodeBoardViewport(raw)).toBeNull();
  });

  it('clamps and normalises a viewport at every boundary', () => {
    expect(clampBoardZoom(MIN_BOARD_ZOOM / 2)).toBe(MIN_BOARD_ZOOM);
    expect(clampBoardZoom(MAX_BOARD_ZOOM * 2)).toBe(MAX_BOARD_ZOOM);
    expect(clampBoardZoom(Number.NaN)).toBe(DEFAULT_BOARD_VIEWPORT.zoom);
    expect(normalizeBoardViewport({ x: Number.NaN, y: Number.POSITIVE_INFINITY, zoom: 9 })).toEqual(
      {
        x: 0,
        y: 0,
        zoom: MAX_BOARD_ZOOM,
      },
    );
  });

  it('encodes a normalised viewport', () => {
    expect(JSON.parse(encodeBoardViewport({ x: 1, y: 2, zoom: 99 }))).toEqual({
      version: 1,
      x: 1,
      y: 2,
      zoom: MAX_BOARD_ZOOM,
    });
  });

  it('puts a node in the middle of the canvas at the current pan and zoom', () => {
    expect(
      viewportCenterPosition(
        { x: 0, y: 0, zoom: 1 },
        { width: 800, height: 600 },
        { width: 200, height: 100 },
      ),
    ).toEqual({ x: 300, y: 250 });

    expect(
      viewportCenterPosition(
        { x: -200, y: -100, zoom: 2 },
        { width: 800, height: 600 },
        { width: 200, height: 100 },
      ),
    ).toEqual({ x: 200, y: 150 });
  });
});

describe('groups', () => {
  const nodes: BoardNode[] = [
    node('g1', { kind: 'group', z: -1 }),
    node('g2', { kind: 'group', z: -2, parent: 'g1' }),
    node('p1', { kind: 'paper', refId: 'src-001', parent: 'g1', x: 10, y: 10 }),
    node('p2', { kind: 'paper', refId: 'src-002', parent: 'g2', x: 20, y: 20 }),
    node('free', { kind: 'text', x: 30, y: 30 }),
  ];

  it('collects direct children only', () => {
    expect(childNodes(nodes, 'g1').map((child) => child.id)).toEqual(['g2', 'p1']);
    expect(childNodes(nodes, 'g2').map((child) => child.id)).toEqual(['p2']);
  });

  it('moves a group with every descendant and leaves the rest alone', () => {
    const moved = moveGroupBy(nodes, 'g1', 12, -4);
    const byId = new Map(moved.map((candidate) => [candidate.id, candidate]));
    expect(byId.get('g1')).toMatchObject({ x: 12, y: -4 });
    expect(byId.get('g2')).toMatchObject({ x: 12, y: -4 });
    expect(byId.get('p1')).toMatchObject({ x: 22, y: 6 });
    expect(byId.get('p2')).toMatchObject({ x: 32, y: 16 });
    expect(byId.get('free')).toMatchObject({ x: 30, y: 30 });
    expect(nodes[1]!.x).toBe(0);
  });

  it('moves a nested group without its parent', () => {
    const moved = moveGroupBy(nodes, 'g2', 5, 5);
    const byId = new Map(moved.map((candidate) => [candidate.id, candidate]));
    expect(byId.get('g1')).toMatchObject({ x: 0, y: 0 });
    expect(byId.get('g2')).toMatchObject({ x: 5, y: 5 });
    expect(byId.get('p2')).toMatchObject({ x: 25, y: 25 });
  });

  it('returns an untouched copy for a zero delta', () => {
    const same = moveGroupBy(nodes, 'g1', 0, 0);
    expect(same).toEqual(nodes);
    expect(same).not.toBe(nodes);
  });

  it('survives a cycle in the parent chain', () => {
    const cyclic = [node('a', { parent: 'b' }), node('b', { parent: 'a' })];
    expect(moveGroupBy(cyclic, 'a', 1, 1)).toHaveLength(2);
  });

  it('hides children of a collapsed group, including descendants', () => {
    const collapsed = nodes.map((candidate) =>
      candidate.id === 'g1' ? { ...candidate, collapsed: true } : candidate,
    );
    expect([...hiddenNodeIds(collapsed)].sort()).toEqual(['g2', 'p1', 'p2']);
    expect(hiddenNodeIds(nodes).size).toBe(0);
  });

  it('respects a collapsed nested group and a dangling parent', () => {
    const nested = nodes.map((candidate) =>
      candidate.id === 'g2' ? { ...candidate, collapsed: true } : candidate,
    );
    expect([...hiddenNodeIds(nested)]).toEqual(['p2']);

    const dangling = [node('orphan', { parent: 'missing' })];
    expect(hiddenNodeIds(dangling).size).toBe(0);
  });

  it('sorts nodes top-to-bottom, then left-to-right, then by id', () => {
    const order = visualOrder([
      node('b', { x: 40, y: 10 }),
      node('a', { x: 10, y: 10 }),
      node('c', { x: 0, y: 50 }),
      node('d', { x: 0, y: 50 }),
    ]);
    expect(order.map((candidate) => candidate.id)).toEqual(['a', 'b', 'c', 'd']);
  });
});

describe('removing a node', () => {
  const nodes: BoardNode[] = [
    node('g1', { kind: 'group' }),
    node('p1', { kind: 'paper', parent: 'g1' }),
    node('p2', { kind: 'paper' }),
  ];
  const edges: BoardEdge[] = [
    edge('e1', 'g1', 'p1'),
    edge('e2', 'p1', 'p2'),
    edge('e3', 'p2', 'g1'),
  ];

  it('drops every edge that touches the removed node', () => {
    expect(edgesAfterNodeRemoval(edges, 'p1').map((candidate) => candidate.id)).toEqual(['e3']);
  });

  it('removes the node, detaches children and prunes its edges', () => {
    const result = removeNodeFromBoard(nodes, edges, 'g1');
    expect(result.nodes.map((candidate) => candidate.id)).toEqual(['p1', 'p2']);
    expect(result.nodes[0]?.parent).toBeUndefined();
    expect('parent' in (result.nodes[0] ?? {})).toBe(false);
    expect(result.edges.map((candidate) => candidate.id)).toEqual(['e2']);
  });

  it('is a no-op for an unknown id', () => {
    const result = removeNodeFromBoard(nodes, edges, 'missing');
    expect(result.nodes).toEqual(nodes);
    expect(result.edges).toEqual(edges);
  });
});
