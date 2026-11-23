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
import {
  abstractSnippet,
  groupHeading,
  hiddenNodeIds,
  paperHeading,
  visualOrder,
} from './boardModel';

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
  /** Group under the pointer while a card is dragged. */
  dropTargetId?: string | null;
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

/** A card's resolved display title, for the group picker's rows. */
function candidateTitle(node: BoardNode, refs: BoardGraphRefs | undefined): string {
  if (node.kind === 'paper') {
    const source = node.refId === null || refs === undefined ? undefined : refs.source(node.refId);
    return paperHeading({
      override: node.title,
      sourceTitle: source?.title ?? '',
      url: source?.url ?? null,
      doi: source?.doi ?? null,
    }).title;
  }
  if (node.kind === 'note') {
    const note = node.refId === null || refs === undefined ? undefined : refs.note(node.refId);
    return note?.title ?? node.title ?? 'Untitled note';
  }
  if (node.kind === 'text') return titleFromBody(node.body);
  return groupHeading(node.title);
}

/** The group title a card's `Remove from group` control names, or ''. */
function parentTitleOf(node: BoardNode, nodes: readonly BoardNode[]): string {
  if (node.parent === undefined) return '';
  const parent = nodes.find((candidate) => candidate.id === node.parent);
  return parent !== undefined && parent.kind === 'group' ? groupHeading(parent.title) : '';
}

function paperData(
  node: BoardNode,
  refs: BoardGraphRefs | undefined,
): Pick<BoardNodeData, 'title' | 'summary' | 'origin' | 'meta' | 'status' | 'placeholder'> {
  const source = node.refId === null || refs === undefined ? undefined : refs.source(node.refId);
  const placeholder = node.refId !== null && refs !== undefined && source === undefined;
  const heading = paperHeading({
    override: node.title,
    sourceTitle: source?.title ?? '',
    url: source?.url ?? null,
    doi: source?.doi ?? null,
  });
  const meta =
    source === undefined
      ? ''
      : [source.authors[0], source.year === null ? '' : String(source.year)]
          .filter((part) => part !== '')
          .join(', ');

  return {
    title: heading.title,
    summary: abstractSnippet(source?.abstract),
    origin: heading.origin,
    meta,
    status: source?.status ?? null,
    placeholder,
  };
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
  hidden: ReadonlySet<string>,
  refs: BoardGraphRefs | undefined,
  dropTargetId: string | null,
): BoardNodeData {
  const base = {
    node,
    hiddenCount: 0,
    placeholder: false,
    status: null,
    summary: '',
    origin: '',
    parentTitle: parentTitleOf(node, nodes),
    childCount: 0,
    dropTarget: false,
    groupCandidates: [],
  };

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
  const groupCandidates = visualOrder(nodes)
    .filter(
      (candidate) =>
        candidate.kind !== 'group' && candidate.parent !== node.id && !hidden.has(candidate.id),
    )
    .map((candidate) => ({
      id: candidate.id,
      kind: candidate.kind,
      title: candidateTitle(candidate, refs),
    }));

  return {
    ...base,
    title: groupHeading(node.title),
    meta: `${children.length} ${children.length === 1 ? 'card' : 'cards'}`,
    hiddenCount: node.collapsed ? children.length : 0,
    childCount: children.length,
    dropTarget: node.id === dropTargetId,
    groupCandidates,
  };
}

function flowNode(
  node: BoardNode,
  nodes: readonly BoardNode[],
  hidden: ReadonlySet<string>,
  options: BoardGraphOptions,
): BoardFlowNode {
  const preview = options.previewGroupBox?.[node.id];
  const position =
    preview === undefined ? { x: node.x, y: node.y } : { x: preview.x, y: preview.y };
  const data = nodeData(node, nodes, hidden, options.refs, options.dropTargetId ?? null);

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
      .map((node) => flowNode(node, nodes, hidden, options)),
    flowEdges: edges
      .filter((edge) => !hidden.has(edge.from) && !hidden.has(edge.to))
      .map((edge) => flowEdge(edge, openEdgeId)),
  };
}
