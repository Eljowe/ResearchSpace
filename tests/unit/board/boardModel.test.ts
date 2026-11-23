import { describe, expect, it } from 'vitest';
import {
  ABSTRACT_SNIPPET_LIMIT,
  BOARD_EDGE_KINDS,
  BOARD_EDGE_LABELS,
  BOARD_NODE_LABELS,
  DEFAULT_BOARD_VIEWPORT,
  DEFAULT_GROUP_SIZE,
  MAX_BOARD_ZOOM,
  MIN_BOARD_ZOOM,
  NODE_SIZES,
  NUDGE_STEP,
  abstractSnippet,
  canConnect,
  cardCenter,
  childNodes,
  clampBoardZoom,
  clampCardIntoGroup,
  decodeBoardViewport,
  edgesAfterNodeRemoval,
  encodeBoardViewport,
  filterBoardCandidates,
  findNodeByRef,
  GROUP_CARD_INSET,
  GROUP_HEADER_INSET,
  groupAtPoint,
  groupHeading,
  groupParentPatch,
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
  paperHeading,
  planAddNode,
  removeNodeFromBoard,
  viewportCenterPosition,
  visualOrder,
  type BoardCandidate,
  type GroupAtPointOptions,
  type NewBoardNode,
  type PaperHeading,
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

describe('abstractSnippet', () => {
  it.each([
    { label: 'null', text: null, expected: '' },
    { label: 'undefined', text: undefined, expected: '' },
    { label: 'an empty string', text: '', expected: '' },
    { label: 'whitespace only', text: ' \n\t  ', expected: '' },
    {
      label: 'newlines and indentation',
      text: 'Line one.\n  Line two.',
      expected: 'Line one. Line two.',
    },
    {
      label: 'runs of spaces and blank lines',
      text: '  Sparse   routing\n\n  is  cheap. ',
      expected: 'Sparse routing is cheap.',
    },
    {
      label: 'a short abstract unchanged',
      text: 'Retrieval augmented generation.',
      expected: 'Retrieval augmented generation.',
    },
    {
      label: 'text exactly at the limit',
      text: 'a'.repeat(ABSTRACT_SNIPPET_LIMIT),
      expected: 'a'.repeat(ABSTRACT_SNIPPET_LIMIT),
    },
  ])('collapses $label', ({ text, expected }) => {
    expect(abstractSnippet(text)).toBe(expected);
  });

  it('honours a custom limit and cuts at a word inside it', () => {
    const text = 'Retrieval augmented generation pairs a parametric model with a dense index';
    expect(abstractSnippet(text, 32)).toBe('Retrieval augmented generation…');
  });

  it('returns nothing for a zero limit', () => {
    expect(abstractSnippet('Something', 0)).toBe('');
  });

  it('hard-cuts a single overlong word', () => {
    expect(abstractSnippet('x'.repeat(300), 10)).toBe(`${'x'.repeat(9)}…`);
  });

  it('never exceeds the default limit and ends on a word boundary', () => {
    const sentence =
      'The Transformer replaces recurrence with attention alone, improving translation quality while training in a fraction of the time.';
    const long = `${sentence} ${sentence} ${sentence}`;

    const result = abstractSnippet(long);

    expect(result.length).toBeLessThanOrEqual(ABSTRACT_SNIPPET_LIMIT);
    expect(result.endsWith('…')).toBe(true);
    const cut = result.slice(0, -1);
    expect(long.startsWith(cut)).toBe(true);
    expect(long.charAt(cut.length)).toBe(' ');
  });
});

describe('paperHeading', () => {
  type HeadingInput = Parameters<typeof paperHeading>[0];

  it.each<{ label: string; input: HeadingInput; expected: PaperHeading }>([
    {
      label: 'a rename over the live title',
      input: { override: 'My working name', sourceTitle: 'Sparse routing' },
      expected: { title: 'My working name', origin: 'was: Sparse routing' },
    },
    {
      label: 'a snapshot equal to the live title as no rename',
      input: { override: 'Sparse routing', sourceTitle: 'Sparse routing' },
      expected: { title: 'Sparse routing', origin: '' },
    },
    {
      label: 'a padded snapshot equal to the live title as no rename',
      input: { override: '  Sparse routing  ', sourceTitle: ' Sparse routing ' },
      expected: { title: 'Sparse routing', origin: '' },
    },
    {
      label: 'no override with a live title',
      input: { override: null, sourceTitle: 'Sparse routing' },
      expected: { title: 'Sparse routing', origin: '' },
    },
    {
      label: 'no override with a URL',
      input: { override: null, sourceTitle: 'Sparse routing', url: 'https://example.org/p' },
      expected: { title: 'Sparse routing', origin: 'https://example.org/p' },
    },
    {
      label: 'no override with a DOI only',
      input: { override: undefined, sourceTitle: 'Sparse routing', doi: '10.1000/xyz' },
      expected: { title: 'Sparse routing', origin: 'doi:10.1000/xyz' },
    },
    {
      label: 'a trimmed URL ahead of the DOI',
      input: {
        override: null,
        sourceTitle: 'Sparse routing',
        url: ' https://example.org/p ',
        doi: '10.1000/xyz',
      },
      expected: { title: 'Sparse routing', origin: 'https://example.org/p' },
    },
    {
      label: 'a rename ahead of a URL',
      input: {
        override: 'Mine',
        sourceTitle: 'Sparse routing',
        url: 'https://example.org/p',
      },
      expected: { title: 'Mine', origin: 'was: Sparse routing' },
    },
    {
      label: 'a whitespace-only override as absent',
      input: {
        override: '   ',
        sourceTitle: 'Sparse routing',
        url: 'https://example.org/p',
      },
      expected: { title: 'Sparse routing', origin: 'https://example.org/p' },
    },
    {
      label: 'a whitespace-only override with no fallback line',
      input: { override: '  ', sourceTitle: 'Sparse routing' },
      expected: { title: 'Sparse routing', origin: '' },
    },
    {
      label: 'a padded rename',
      input: { override: '  Mine  ', sourceTitle: 'Live title' },
      expected: { title: 'Mine', origin: 'was: Live title' },
    },
    {
      label: 'a rename with no live title',
      input: { override: 'Mine', sourceTitle: '' },
      expected: { title: 'Mine', origin: '' },
    },
    {
      label: 'an empty override and no live title',
      input: { override: '', sourceTitle: '' },
      expected: { title: 'Untitled paper', origin: '' },
    },
    {
      label: 'everything empty',
      input: { override: null, sourceTitle: '   ', url: '  ', doi: null },
      expected: { title: 'Untitled paper', origin: '' },
    },
  ])('resolves $label', ({ input, expected }) => {
    expect(paperHeading(input)).toEqual(expected);
  });
});

describe('groupHeading', () => {
  it.each<{ label: string; override: string | null; expected: string }>([
    { label: 'a missing title', override: null, expected: 'Group' },
    { label: 'an empty title', override: '', expected: 'Group' },
    { label: 'a whitespace-only title', override: '   ', expected: 'Group' },
    { label: 'a stored name', override: ' Methods ', expected: 'Methods' },
    { label: 'the default name', override: 'Group', expected: 'Group' },
  ])('resolves $label', ({ override, expected }) => {
    expect(groupHeading(override)).toBe(expected);
  });
});

describe('groupAtPoint', () => {
  function group(
    id: string,
    x: number,
    y: number,
    size: { w?: number; h?: number } = {},
  ): BoardNode {
    return node(id, { kind: 'group', x, y, z: -1, ...size });
  }

  it.each<{
    label: string;
    nodes: BoardNode[];
    point: { x: number; y: number };
    options?: GroupAtPointOptions;
    expected: string | null;
  }>([
    {
      label: 'a point inside the default frame',
      nodes: [group('g', 100, 100)],
      point: { x: 200, y: 200 },
      expected: 'g',
    },
    {
      label: 'a point on the top-left border',
      nodes: [group('g', 100, 100)],
      point: { x: 100, y: 100 },
      expected: 'g',
    },
    {
      label: 'a point on the far border',
      nodes: [group('g', 100, 100)],
      point: {
        x: 100 + DEFAULT_GROUP_SIZE.width,
        y: 100 + DEFAULT_GROUP_SIZE.height,
      },
      expected: 'g',
    },
    {
      label: 'a point just past the far border',
      nodes: [group('g', 100, 100)],
      point: {
        x: 100 + DEFAULT_GROUP_SIZE.width + 1,
        y: 100 + DEFAULT_GROUP_SIZE.height,
      },
      expected: null,
    },
    {
      label: 'a point outside the frame',
      nodes: [group('g', 100, 100)],
      point: { x: 20, y: 20 },
      expected: null,
    },
    {
      label: 'an overlapping point in the smaller frame',
      nodes: [group('big', 0, 0, { w: 400, h: 300 }), group('small', 50, 50, { w: 200, h: 150 })],
      point: { x: 100, y: 100 },
      expected: 'small',
    },
    {
      label: 'an overlapping point only in the larger frame',
      nodes: [group('big', 0, 0, { w: 400, h: 300 }), group('small', 50, 50, { w: 200, h: 150 })],
      point: { x: 20, y: 20 },
      expected: 'big',
    },
    {
      label: 'a point inside an excluded frame',
      nodes: [group('g', 100, 100)],
      point: { x: 200, y: 200 },
      options: { exclude: new Set(['g']) },
      expected: null,
    },
    {
      label: 'a point inside a frame whose sibling is excluded',
      nodes: [group('g', 100, 100), group('other', 100, 100)],
      point: { x: 200, y: 200 },
      options: { exclude: new Set(['other']) },
      expected: 'g',
    },
    {
      label: 'a point over a non-group node with a stored frame',
      nodes: [node('paper', { kind: 'paper', x: 0, y: 0, w: 200, h: 100 })],
      point: { x: 50, y: 50 },
      expected: null,
    },
    {
      label: 'a stored group size',
      nodes: [group('small', 10, 10, { w: 100, h: 80 })],
      point: { x: 100, y: 80 },
      expected: 'small',
    },
  ])('returns the expected group for $label', ({ nodes, point, options, expected }) => {
    const result = groupAtPoint(nodes, point, options ?? {});
    expect(result?.id ?? null).toBe(expected);
  });
});

describe('cardCenter', () => {
  it.each<{
    label: string;
    input: BoardNode;
    expected: { x: number; y: number };
  }>([
    {
      label: 'a paper from NODE_SIZES',
      input: node('p', { kind: 'paper', x: 10, y: 20 }),
      expected: { x: 130, y: 86 },
    },
    {
      label: 'a note from NODE_SIZES',
      input: node('n', { kind: 'note', x: 0, y: 0 }),
      expected: { x: 118, y: 60 },
    },
    {
      label: 'a text card from NODE_SIZES',
      input: node('t', { kind: 'text', x: 0, y: 0 }),
      expected: { x: 116, y: 66 },
    },
    {
      label: 'a group from its default frame',
      input: node('g', { kind: 'group', x: 0, y: 0 }),
      expected: { x: NODE_SIZES.group.width / 2, y: NODE_SIZES.group.height / 2 },
    },
    {
      label: 'a group from its stored frame',
      input: node('g', { kind: 'group', x: 20, y: 30, w: 100, h: 80 }),
      expected: { x: 70, y: 70 },
    },
    {
      label: 'a card from a stored frame that overrides its kind',
      input: node('p', { kind: 'paper', x: 10, y: 10, w: 200, h: 100 }),
      expected: { x: 110, y: 60 },
    },
  ])('centres $label', ({ input, expected }) => {
    expect(cardCenter(input)).toEqual(expected);
  });
});

describe('clampCardIntoGroup', () => {
  const group = { x: 100, y: 100, w: 360, h: 260 };
  const card = { width: 100, height: 80 };
  const top = 100 + GROUP_HEADER_INSET;
  const left = 100 + GROUP_CARD_INSET;
  const right = 100 + 360 - GROUP_CARD_INSET - card.width;
  const bottom = 100 + 260 - GROUP_CARD_INSET - card.height;

  it('reserves 8px on the sides and bottom and 80px at the top', () => {
    expect(GROUP_CARD_INSET).toBe(8);
    expect(GROUP_HEADER_INSET).toBe(80);
  });

  it.each<{
    label: string;
    position: { x: number; y: number };
    frame: { x: number; y: number; w?: number; h?: number };
    size: { width: number; height: number };
    expected: { x: number; y: number };
  }>([
    {
      label: 'a card already inside',
      position: { x: 140, y: 200 },
      frame: group,
      size: card,
      expected: { x: 140, y: 200 },
    },
    {
      label: 'a card past the left and top edges',
      position: { x: 20, y: 30 },
      frame: group,
      size: card,
      expected: { x: left, y: top },
    },
    {
      label: 'a card past the right and bottom edges',
      position: { x: 500, y: 500 },
      frame: group,
      size: card,
      expected: { x: right, y: bottom },
    },
    {
      label: 'a frame narrower than the card',
      position: { x: 100, y: 200 },
      frame: { x: 100, y: 100, w: 100, h: 260 },
      size: { width: 200, height: 80 },
      expected: { x: left, y: 200 },
    },
    {
      label: 'a frame shorter than the card',
      position: { x: 150, y: 100 },
      frame: { x: 100, y: 100, w: 360, h: 100 },
      size: { width: 100, height: 200 },
      expected: { x: 150, y: top },
    },
    {
      label: 'a stored group size',
      position: { x: 500, y: 500 },
      frame: { x: 100, y: 100, w: 300, h: 200 },
      size: card,
      expected: { x: 292, y: 212 },
    },
  ])('handles $label', ({ position, frame, size, expected }) => {
    expect(clampCardIntoGroup(position, frame, size)).toEqual(expected);
  });
});

describe('groupParentPatch', () => {
  it('joins a group with the group id', () => {
    expect(groupParentPatch({ id: 'p1' }, 'g1')).toEqual({
      id: 'p1',
      patch: { parent: 'g1' },
    });
  });

  it('clears membership with a null parent', () => {
    expect(groupParentPatch({ id: 'p1' }, null)).toEqual({
      id: 'p1',
      patch: { parent: null },
    });
  });

  it('does not mutate the node it reads', () => {
    const paper = node('p1', { parent: 'g1' });
    groupParentPatch(paper, null);
    expect(paper.parent).toBe('g1');
  });
});
