import { describe, expect, it } from 'vitest';
import { buildBoardGraph, type BoardGraphRefs } from '../../../src/features/board/boardGraph';
import type { BoardEdge, BoardNode, Note, Source } from '../../../src/lib/db/types';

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

function edge(id: string, from: string, to: string, overrides: Partial<BoardEdge> = {}): BoardEdge {
  return { id, from, to, kind: 'cites', ...overrides };
}

const viewport = { x: 0, y: 0, zoom: 1 };

function source(id: string, overrides: Partial<Source> = {}): Source {
  return {
    id,
    title: 'Sparse routing',
    authors: ['Okafor'],
    year: 2024,
    venue: 'NeurIPS',
    status: 'reading',
    tags: [],
    kind: 'pdf',
    addedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function note(id: string, overrides: Partial<Note> = {}): Note {
  return {
    id,
    title: 'Reading log',
    body: 'Routing entropy matters.\nSecond line.',
    sourceIds: [],
    tags: [],
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function refs(sources: Source[], notes: Note[]): BoardGraphRefs {
  const bySource = new Map(sources.map((item) => [item.id, item]));
  const byNote = new Map(notes.map((item) => [item.id, item]));
  return {
    source: (id) => bySource.get(id),
    note: (id) => byNote.get(id),
  };
}

describe('buildBoardGraph', () => {
  it('orders nodes top-to-bottom, then left-to-right, then by id', () => {
    const nodes = [
      node('late', { x: 0, y: 100 }),
      node('z-first', { x: 0, y: 0 }),
      node('a-first', { x: 0, y: 0 }),
      node('right', { x: 50, y: 0 }),
    ];

    const graph = buildBoardGraph(nodes, [], { viewport });
    expect(graph.flowNodes.map((candidate) => candidate.id)).toEqual([
      'a-first',
      'z-first',
      'right',
      'late',
    ]);
  });

  it('drops the children and edges of a collapsed group', () => {
    const nodes = [
      node('group', { kind: 'group', z: -1, collapsed: true }),
      node('inside', { parent: 'group', x: 10 }),
      node('outside', { x: 400 }),
    ];
    const edges = [edge('kept', 'outside', 'group'), edge('dropped', 'group', 'inside')];

    const graph = buildBoardGraph(nodes, edges, { viewport });

    expect(graph.flowNodes.map((candidate) => candidate.id)).toEqual(['group', 'outside']);
    expect(graph.flowEdges.map((candidate) => candidate.id)).toEqual(['kept']);
  });

  it('counts hidden descendants when a group is collapsed', () => {
    const nodes = [
      node('group', { kind: 'group', collapsed: true }),
      node('child', { kind: 'note', parent: 'group' }),
      node('grandchild', { kind: 'text', parent: 'child' }),
    ];

    const graph = buildBoardGraph(nodes, [], { viewport });
    const group = graph.flowNodes.find((candidate) => candidate.id === 'group');

    expect(group?.data.hiddenCount).toBe(2);
    expect(group?.data.meta).toBe('2 cards');
  });

  it('flags a missing reference as a placeholder with the stored title', () => {
    const nodes = [
      node('paper', { refId: 'gone', title: 'Stored paper' }),
      node('note', { kind: 'note', refId: 'gone-note', title: 'Stored note' }),
      node('text', { kind: 'text', body: 'A thought' }),
    ];

    const graph = buildBoardGraph(nodes, [], { viewport, refs: refs([], []) });
    const paper = graph.flowNodes.find((candidate) => candidate.id === 'paper');
    const noteNode = graph.flowNodes.find((candidate) => candidate.id === 'note');
    const text = graph.flowNodes.find((candidate) => candidate.id === 'text');

    expect(paper?.data.placeholder).toBe(true);
    expect(paper?.data.title).toBe('Stored paper');
    expect(paper?.data.status).toBeNull();
    expect(paper?.data.summary).toBe('');
    expect(paper?.data.origin).toBe('');
    expect(noteNode?.data.placeholder).toBe(true);
    expect(noteNode?.data.title).toBe('Stored note');
    expect(text?.data.placeholder).toBe(false);
  });

  it('resolves a paper to its source and names the node for assistive tech', () => {
    const nodes = [node('paper', { refId: 'src-1' })];

    const graph = buildBoardGraph(nodes, [], {
      viewport,
      refs: refs([source('src-1')], []),
    });
    const paper = graph.flowNodes[0];

    expect(paper?.data.placeholder).toBe(false);
    expect(paper?.data.title).toBe('Sparse routing');
    expect(paper?.data.summary).toBe('');
    expect(paper?.data.origin).toBe('');
    expect(paper?.data.meta).toBe('Okafor, 2024');
    expect(paper?.data.status).toBe('reading');
    expect(paper?.ariaLabel).toBe('paper: Sparse routing');
  });

  it('summarises the abstract and shows the URL as the origin', () => {
    const abstract =
      'Sparse routing reaches dense-model quality with far fewer operations per token, and a small load-balancing loss keeps expert utilisation stable.';
    const nodes = [node('paper', { refId: 'src-1', title: 'Sparse routing' })];

    const graph = buildBoardGraph(nodes, [], {
      viewport,
      refs: refs(
        [source('src-1', { abstract, url: 'https://example.org/tmlr/sparse-routing' })],
        [],
      ),
    });
    const paper = graph.flowNodes[0];

    expect(paper?.data.summary).toBe(abstract);
    expect(paper?.data.origin).toBe('https://example.org/tmlr/sparse-routing');
    expect(paper?.data.title).toBe('Sparse routing');
  });

  it('shortens a long abstract to the card summary', () => {
    const abstract = 'Attention replaces recurrence. '.repeat(20).trim();
    const nodes = [node('paper', { refId: 'src-1' })];

    const graph = buildBoardGraph(nodes, [], {
      viewport,
      refs: refs([source('src-1', { abstract })], []),
    });
    const summary = graph.flowNodes[0]?.data.summary ?? '';

    expect(summary.length).toBeLessThanOrEqual(170);
    expect(summary.endsWith('…')).toBe(true);
  });

  it('keeps a rename and shows the live title as its origin', () => {
    const nodes = [node('paper', { refId: 'src-1', title: 'My working name' })];

    const graph = buildBoardGraph(nodes, [], {
      viewport,
      refs: refs([source('src-1')], []),
    });
    const paper = graph.flowNodes[0];

    expect(paper?.data.title).toBe('My working name');
    expect(paper?.data.origin).toBe('was: Sparse routing');
    expect(paper?.ariaLabel).toBe('paper: My working name');
  });

  it('treats the stored snapshot as no rename and shows the DOI instead', () => {
    const nodes = [node('paper', { refId: 'src-1', title: 'Sparse routing' })];

    const graph = buildBoardGraph(nodes, [], {
      viewport,
      refs: refs([source('src-1', { doi: '10.1000/xyz' })], []),
    });

    expect(graph.flowNodes[0]?.data.title).toBe('Sparse routing');
    expect(graph.flowNodes[0]?.data.origin).toBe('doi:10.1000/xyz');
  });

  it('leaves summary and origin empty for notes, text and groups', () => {
    const nodes = [
      node('n', { kind: 'note', refId: 'note-1' }),
      node('t', { kind: 'text', body: 'A thought' }),
      node('g', { kind: 'group', title: '  Methods  ' }),
    ];

    const graph = buildBoardGraph(nodes, [], {
      viewport,
      refs: refs([], [note('note-1')]),
    });
    const byId = new Map(graph.flowNodes.map((candidate) => [candidate.id, candidate]));

    for (const id of ['n', 't', 'g']) {
      expect(byId.get(id)?.data.summary).toBe('');
      expect(byId.get(id)?.data.origin).toBe('');
    }
    expect(byId.get('g')?.data.title).toBe('Methods');
    expect(byId.get('g')?.ariaLabel).toBe('group: Methods');
  });

  it('resolves a note to its title and first line', () => {
    const nodes = [node('n', { kind: 'note', refId: 'note-1' })];

    const graph = buildBoardGraph(nodes, [], {
      viewport,
      refs: refs([], [note('note-1')]),
    });
    const mapped = graph.flowNodes[0];

    expect(mapped?.data.placeholder).toBe(false);
    expect(mapped?.data.title).toBe('Reading log');
    expect(mapped?.data.meta).toBe('Routing entropy matters.');
    expect(mapped?.ariaLabel).toBe('note: Reading log');
  });

  it('maps edges to source and target and marks the open menu', () => {
    const nodes = [node('a'), node('b')];
    const stored = edge('e1', 'a', 'b', { label: 'builds on' });

    const graph = buildBoardGraph(nodes, [stored], { viewport, openEdgeId: 'e1' });
    const mapped = graph.flowEdges[0];

    expect(mapped).toMatchObject({ id: 'e1', source: 'a', target: 'b', type: 'relation' });
    expect(mapped?.data?.edge).toBe(stored);
    expect(mapped?.data?.menuOpen).toBe(true);
  });

  it('applies a preview group box to position and flow size', () => {
    const nodes = [node('group', { kind: 'group', x: 10, y: 20, w: 300, h: 200 })];

    const graph = buildBoardGraph(nodes, [], {
      viewport,
      previewGroupBox: { group: { x: 40, y: 50, w: 420, h: 320 } },
    });
    const group = graph.flowNodes[0];

    expect(group?.position).toEqual({ x: 40, y: 50 });
    expect(group?.style).toMatchObject({ width: 420, height: 320 });
    expect(group?.ariaLabel).toBe('group: Group');
  });
});
