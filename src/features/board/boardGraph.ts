/**
 * Pure translation from the stored board layout to React Flow nodes and edges.
 *
 * The canvas only renders this result, which keeps ordering, group hiding,
 * placeholder resolution and edge mapping testable without the DOM.
 */

import type { BoardEdge, BoardNode, BoardViewport, Note, Source } from '../../lib/db/types';
import {
  DEFAULT_GROUP_SIZE,
  nodeAriaLabel,
  type BoardEdgeData,
  type BoardFlowEdge,
  type BoardFlowNode,
  type BoardNodeBox,
  type BoardNodeData,
} from './boardUi';
import { hiddenNodeIds, visualOrder } from './boardModel';

/** Library lookups used to resolve a paper or note node's display line. */
export interface BoardGraphRefs {
  source(id: string): Source | undefined;
  note(id: string): Note | undefined;
}

export interface BoardGraphOptions {
  viewport: BoardViewport;
  /** Live group frame while a resize is in progress. */
  previewGroupBox?: Readonly<Record<string, BoardNodeBox>>;
  /** Edge whose relation menu is open. */
  openEdgeId?: string | null;
  refs?: BoardGraphRefs;
}

export interface BoardGraph {
  flowNodes: BoardFlowNode[];
  flowEdges: BoardFlowEdge[];
}

const SNIPPET_LENGTH = 120;

function snippet(text: string): string {
  const line = text
    .split('\n')
    .map((candidate) => candidate.trim())
    .find((candidate) => candidate.length > 0);
  if (line === undefined) return '';
  return line.length > SNIPPET_LENGTH ? `${line.slice(0, SNIPPET_LENGTH - 1)}…` : line;
}

function titleFromBody(body: string | undefined): string {
  const line = body === undefined ? '' : snippet(body);
  return line.length > 0 ? line : 'Text';
}

/** Every node below a group, however deep, so collapsing can count them. */
function descendants(nodes: readonly BoardNode[], groupId: string): BoardNode[] {
  const result: BoardNode[] = [];
  const pending = [groupId];
  const seen = new Set<string>(pending);

  while (pending.length > 0) {
    const parentId = pending.pop() as string;
    for (const node of nodes) {
      if (node.parent !== parentId || seen.has(node.id)) continue;
      seen.add(node.id);
      result.push(node);
      pending.push(node.id);
    }
  }

  return result;
}

function paperData(
  node: BoardNode,
  refs: BoardGraphRefs | undefined,
): Pick<BoardNodeData, 'title' | 'meta' | 'status' | 'placeholder'> {
  const source = node.refId === null || refs === undefined ? undefined : refs.source(node.refId);
  const placeholder = node.refId !== null && refs !== undefined && source === undefined;
  const title = source?.title ?? node.title ?? 'Untitled paper';
  const meta =
    source === undefined
      ? ''
      : [source.authors[0], source.year === null ? '' : String(source.year)]
          .filter((part) => part !== '')
          .join(', ');

  return { title, meta, status: source?.status ?? null, placeholder };
}

function noteData(
  node: BoardNode,
  refs: BoardGraphRefs | undefined,
): Pick<BoardNodeData, 'title' | 'meta' | 'placeholder'> {
  const note = node.refId === null || refs === undefined ? undefined : refs.note(node.refId);
  const placeholder = node.refId !== null && refs !== undefined && note === undefined;

  return {
    title: note?.title ?? node.title ?? 'Untitled note',
    meta: note === undefined ? '' : snippet(note.body),
    placeholder,
  };
}

function nodeData(
  node: BoardNode,
  nodes: readonly BoardNode[],
  refs: BoardGraphRefs | undefined,
): BoardNodeData {
  const base = { node, hiddenCount: 0, placeholder: false, status: null };

  if (node.kind === 'paper') {
    return { ...base, ...paperData(node, refs) };
  }
  if (node.kind === 'note') {
    return { ...base, ...noteData(node, refs) };
  }
  if (node.kind === 'text') {
    return { ...base, title: titleFromBody(node.body), meta: node.body ?? '' };
  }

  const children = descendants(nodes, node.id);
  return {
    ...base,
    title: node.title ?? 'Group',
    meta: `${children.length} ${children.length === 1 ? 'card' : 'cards'}`,
    hiddenCount: node.collapsed ? children.length : 0,
  };
}

function flowNode(
  node: BoardNode,
  nodes: readonly BoardNode[],
  options: BoardGraphOptions,
): BoardFlowNode {
  const preview = options.previewGroupBox?.[node.id];
  const position =
    preview === undefined ? { x: node.x, y: node.y } : { x: preview.x, y: preview.y };
  const data = nodeData(node, nodes, options.refs);

  const result: BoardFlowNode = {
    id: node.id,
    type: node.kind,
    position,
    data,
    zIndex: node.z,
    ariaLabel: nodeAriaLabel(node.kind, data.title),
  };

  if (node.kind === 'group') {
    result.style = {
      width: preview?.w ?? node.w ?? DEFAULT_GROUP_SIZE.width,
      height: preview?.h ?? node.h ?? DEFAULT_GROUP_SIZE.height,
    };
  }

  return result;
}

function flowEdge(edge: BoardEdge, openEdgeId: string | null): BoardFlowEdge {
  return {
    id: edge.id,
    source: edge.from,
    target: edge.to,
    type: 'relation',
    data: { edge, menuOpen: edge.id === openEdgeId } satisfies BoardEdgeData,
  };
}

/**
 * Flow nodes are in DOM order (top-to-bottom, then left-to-right) and exclude
 * anything hidden by a collapsed ancestor group. Edges touching a hidden node
 * are dropped as well.
 */
export function buildBoardGraph(
  nodes: readonly BoardNode[],
  edges: readonly BoardEdge[],
  options: BoardGraphOptions,
): BoardGraph {
  const hidden = hiddenNodeIds(nodes);
  const openEdgeId = options.openEdgeId ?? null;

  return {
    flowNodes: visualOrder(nodes)
      .filter((node) => !hidden.has(node.id))
      .map((node) => flowNode(node, nodes, options)),
    flowEdges: edges
      .filter((edge) => !hidden.has(edge.from) && !hidden.has(edge.to))
      .map((edge) => flowEdge(edge, openEdgeId)),
  };
}
