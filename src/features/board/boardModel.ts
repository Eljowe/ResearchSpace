/**
 * Pure board logic: relations, nudging, node placement and viewport encoding.
 *
 * Everything here is synchronous and free of React and the DOM so the canvas
 * behaviour can be tested in isolation. React Flow only renders the results.
 */

import { z } from 'zod';
import {
  BOARD_EDGE_KINDS,
  BOARD_NODE_KINDS,
  type BoardEdge,
  type BoardEdgeKind,
  type BoardNode,
  type BoardNodeKind,
  type BoardViewport,
} from '../../lib/db/types';

export { BOARD_EDGE_KINDS, BOARD_NODE_KINDS };

export const BOARD_EDGE_LABELS: Readonly<Record<BoardEdgeKind, string>> = {
  cites: 'Cites',
  extends: 'Extends',
  supports: 'Supports',
  contradicts: 'Contradicts',
  related: 'Related',
};

export const BOARD_NODE_LABELS: Readonly<Record<BoardNodeKind, string>> = {
  paper: 'Paper',
  note: 'Note',
  text: 'Text',
  group: 'Group',
};

export function isBoardEdgeKind(value: unknown): value is BoardEdgeKind {
  return BOARD_EDGE_KINDS.some((kind) => kind === value);
}

export function isBoardNodeKind(value: unknown): value is BoardNodeKind {
  return BOARD_NODE_KINDS.some((kind) => kind === value);
}

/* --------------------------------------------------------------- headings */

/** Longest summary a paper card shows before it is cut at a word. */
export const ABSTRACT_SNIPPET_LIMIT = 170;

const ELLIPSIS = '…';

/**
 * A one- or two-line summary of a paper's abstract: whitespace (including
 * newlines) collapsed to single spaces, trimmed, and cut at a word with `…`
 * when it is longer than `limit`. The result never exceeds `limit` characters.
 */
export function abstractSnippet(
  text: string | null | undefined,
  limit: number = ABSTRACT_SNIPPET_LIMIT,
): string {
  const collapsed = (text ?? '').replace(/\s+/g, ' ').trim();
  if (collapsed.length === 0 || limit <= 0) return '';
  if (collapsed.length <= limit) return collapsed;

  const room = limit - ELLIPSIS.length;
  if (room <= 0) return ELLIPSIS.slice(0, limit);

  const head = collapsed.slice(0, room + 1);
  const lastSpace = head.lastIndexOf(' ');
  const cut = lastSpace > 0 ? head.slice(0, lastSpace) : collapsed.slice(0, room);
  return `${cut}${ELLIPSIS}`;
}

export interface PaperHeading {
  title: string;
  origin: string;
}

/**
 * The paper card's title and its quiet origin line.
 *
 * `override` is the card's stored title: a rename, or the snapshot taken when
 * the paper was added. The trimmed override wins over the live library title,
 * and an empty or whitespace-only override means "no rename" (that is how a
 * cleared rename is stored). A snapshot equal to the live title is not a
 * rename, so it does not produce an origin line; the line then carries the URL
 * or `doi:<doi>` instead. Everything empty falls back to `Untitled paper`.
 */
export function paperHeading(input: {
  /** The card's stored title: a rename, or the snapshot taken when it was added. */
  override: string | null | undefined;
  /** The live library title. */
  sourceTitle: string;
  url?: string | null;
  doi?: string | null;
}): PaperHeading {
  const override = (input.override ?? '').trim();
  const sourceTitle = input.sourceTitle.trim();
  const title =
    override.length > 0 ? override : sourceTitle.length > 0 ? sourceTitle : 'Untitled paper';

  const url = (input.url ?? '').trim();
  const doi = (input.doi ?? '').trim();
  const origin =
    override.length > 0 && sourceTitle.length > 0 && override !== sourceTitle
      ? `was: ${sourceTitle}`
      : url.length > 0
        ? url
        : doi.length > 0
          ? `doi:${doi}`
          : '';

  return { title, origin };
}

/** A group's title: its trimmed rename, or the plain kind name. */
export function groupHeading(override: string | null | undefined): string {
  const title = (override ?? '').trim();
  return title.length > 0 ? title : 'Group';
}

/* ------------------------------------------------------------------ nudge */

export const NUDGE_STEP = 8;

export type NudgeKey = 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight';

const NUDGE_DELTAS: Readonly<Record<NudgeKey, { x: number; y: number }>> = {
  ArrowUp: { x: 0, y: -1 },
  ArrowDown: { x: 0, y: 1 },
  ArrowLeft: { x: -1, y: 0 },
  ArrowRight: { x: 1, y: 0 },
};

export function isNudgeKey(key: string): key is NudgeKey {
  return key in NUDGE_DELTAS;
}

/** Arrow-key nudge; the default step matches the 8 px grid in TASKS M4-05. */
export function nudgePosition(
  position: { x: number; y: number },
  key: NudgeKey,
  step: number = NUDGE_STEP,
): { x: number; y: number } {
  const delta = NUDGE_DELTAS[key];
  return { x: position.x + delta.x * step, y: position.y + delta.y * step };
}

/* --------------------------------------------------------------- relations */

export type ConnectCheck = { ok: true } | { ok: false; reason: 'self' | 'duplicate' };

/**
 * A relation must join two different nodes and may appear only once in a
 * direction. The reverse direction is a distinct relation.
 */
export function canConnect(
  from: string,
  to: string,
  existing: readonly Pick<BoardEdge, 'from' | 'to'>[],
): ConnectCheck {
  if (from === to) return { ok: false, reason: 'self' };
  if (existing.some((edge) => edge.from === from && edge.to === to)) {
    return { ok: false, reason: 'duplicate' };
  }
  return { ok: true };
}

/** Edges that survive removing a node; the repository cascades the same way. */
export function edgesAfterNodeRemoval(edges: readonly BoardEdge[], nodeId: string): BoardEdge[] {
  return edges.filter((edge) => edge.from !== nodeId && edge.to !== nodeId);
}

/* ------------------------------------------------------------------ adding */

export function findNodeByRef(
  nodes: readonly BoardNode[],
  kind: 'paper' | 'note',
  refId: string,
): BoardNode | undefined {
  return nodes.find((node) => node.kind === kind && node.refId === refId);
}

/** Placeholder rule: a referenced paper or note is gone from the library. */
export function isPlaceholderNode(node: BoardNode, refExists: boolean): boolean {
  return (node.kind === 'paper' || node.kind === 'note') && !refExists;
}

/**
 * Board scope is a filter, not a copy: unfiled nodes (`projectId` absent/null)
 * are visible under every project, and a set project shows only its own nodes.
 * `null` means "All projects".
 */
export function filterBoardNodesByProject(
  nodes: readonly BoardNode[],
  projectId: string | null,
): BoardNode[] {
  if (projectId === null) return [...nodes];
  return nodes.filter(
    (node) =>
      node.projectId === undefined || node.projectId === null || node.projectId === projectId,
  );
}

/** Relations survive only while both endpoints are visible. */
export function filterBoardEdgesForNodes(
  edges: readonly BoardEdge[],
  nodes: readonly BoardNode[],
): BoardEdge[] {
  const ids = new Set(nodes.map((node) => node.id));
  return edges.filter((edge) => ids.has(edge.from) && ids.has(edge.to));
}

export interface NewBoardNode {
  id: string;
  kind: BoardNodeKind;
  refId?: string | null;
  x: number;
  y: number;
  z?: number;
  w?: number;
  h?: number;
  parent?: string;
  title?: string;
  body?: string;
  projectId?: string | null;
}

/** One library row as the board's add picker sees it. */
export interface BoardCandidate {
  id: string;
  kind: 'paper' | 'note';
  title: string;
  authors: readonly string[];
  year: number | null;
}

export interface BoardCandidateRow extends BoardCandidate {
  /** The row is already placed, so picking it centres that node instead. */
  onBoard: boolean;
}

/**
 * Rows for the add picker: case-insensitive match on title, first author or
 * year. Empty queries keep library order. Papers and notes already on the
 * board stay in the list with `onBoard` set rather than disappearing, because
 * picking one focuses its node.
 */
export function filterBoardCandidates(
  items: readonly BoardCandidate[],
  query: string,
  nodes: readonly BoardNode[],
): BoardCandidateRow[] {
  const needle = query.trim().toLowerCase();
  const matched =
    needle.length === 0
      ? items
      : items.filter((item) => {
          const firstAuthor = item.authors[0] ?? '';
          return (
            item.title.toLowerCase().includes(needle) ||
            firstAuthor.toLowerCase().includes(needle) ||
            (item.year !== null && String(item.year).includes(needle))
          );
        });

  return matched.map((item) => ({
    ...item,
    onBoard: findNodeByRef(nodes, item.kind, item.id) !== undefined,
  }));
}

export function nextZ(nodes: readonly BoardNode[]): number {
  return nodes.reduce((highest, node) => Math.max(highest, node.z), 0) + 1;
}

/** Groups sit behind content so their frame never covers a paper or note. */
export function groupZ(nodes: readonly BoardNode[]): number {
  return Math.min(0, ...nodes.map((node) => node.z)) - 1;
}

function buildBoardNode(input: NewBoardNode, z: number): BoardNode {
  const node: BoardNode = {
    id: input.id,
    kind: input.kind,
    refId: input.refId ?? null,
    x: input.x,
    y: input.y,
    z,
    collapsed: false,
  };
  if (input.w !== undefined) node.w = input.w;
  if (input.h !== undefined) node.h = input.h;
  if (input.parent !== undefined) node.parent = input.parent;
  if (input.title !== undefined) node.title = input.title;
  if (input.body !== undefined) node.body = input.body;
  if (input.projectId !== undefined) node.projectId = input.projectId;
  return node;
}

export type AddNodePlan = { action: 'focus'; node: BoardNode } | { action: 'add'; node: BoardNode };

/**
 * Add-node dedupe (TASKS M4-02): adding a paper or note that already has a
 * node focuses the existing node instead of creating a second one.
 */
export function planAddNode(nodes: readonly BoardNode[], input: NewBoardNode): AddNodePlan {
  if ((input.kind === 'paper' || input.kind === 'note') && input.refId != null) {
    const existing = findNodeByRef(nodes, input.kind, input.refId);
    if (existing !== undefined) return { action: 'focus', node: existing };
  }
  return { action: 'add', node: buildBoardNode(input, input.z ?? nextZ(nodes)) };
}

/* --------------------------------------------------------------- viewport */

export interface BoardCanvasSize {
  width: number;
  height: number;
}

export interface BoardNodeSize {
  width: number;
  height: number;
}

/**
 * Board-unit footprint of each card kind. Paper cards follow their content
 * (title, optional summary and origin line), so their height is an estimate
 * used only for placement and focus, not a reserved frame. Kept in step with
 * the card rules in `board.css`.
 */
export const NODE_SIZES: Readonly<Record<BoardNodeKind, BoardCanvasSize>> = {
  paper: { width: 240, height: 132 },
  note: { width: 236, height: 120 },
  text: { width: 232, height: 132 },
  group: { width: 420, height: 380 },
};

export const DEFAULT_GROUP_SIZE: BoardCanvasSize = { width: 420, height: 380 };

export const MIN_BOARD_ZOOM = 0.25;
export const MAX_BOARD_ZOOM = 2;
export const DEFAULT_BOARD_VIEWPORT: BoardViewport = { x: 0, y: 0, zoom: 1 };

/** Breathing room the fit leaves around the layout, on each axis. */
export const BOARD_FIT_PADDING = 0.24;

/**
 * Fitting never zooms out past legibility. A card title is 14px, so 0.65 is
 * the last scale that keeps it above the 9px readable floor; a short window
 * then shows fewer cards at a usable size and the rest is a pan away, instead
 * of the whole board at a 13px label. The manual wheel/keyboard floor stays
 * `MIN_BOARD_ZOOM`, so zooming out further is still the user's choice.
 */
export const BOARD_FIT_MIN_ZOOM = 0.65;

/** The fit never zooms in past 1: a nearly empty board is not blown up. */
export const BOARD_FIT_MAX_ZOOM = 1;

export function clampBoardZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return DEFAULT_BOARD_VIEWPORT.zoom;
  return Math.min(MAX_BOARD_ZOOM, Math.max(MIN_BOARD_ZOOM, zoom));
}

export function normalizeBoardViewport(viewport: BoardViewport): BoardViewport {
  return {
    x: Number.isFinite(viewport.x) ? viewport.x : 0,
    y: Number.isFinite(viewport.y) ? viewport.y : 0,
    zoom: clampBoardZoom(viewport.zoom),
  };
}

/**
 * Top-left board position that puts a node of `nodeSize` in the middle of the
 * canvas at the current pan/zoom (TASKS M4-02: add at the viewport centre).
 */
export function viewportCenterPosition(
  viewport: BoardViewport,
  canvas: BoardCanvasSize,
  nodeSize: BoardNodeSize,
): { x: number; y: number } {
  const safe = normalizeBoardViewport(viewport);
  const width = Number.isFinite(canvas.width) ? canvas.width : 0;
  const height = Number.isFinite(canvas.height) ? canvas.height : 0;

  return {
    x: (width / 2 - safe.x) / safe.zoom - nodeSize.width / 2,
    y: (height / 2 - safe.y) / safe.zoom - nodeSize.height / 2,
  };
}

const BOARD_VIEWPORT_VERSION = 1;

const boardViewportSchema = z
  .object({
    version: z.literal(BOARD_VIEWPORT_VERSION),
    x: z.number().finite(),
    y: z.number().finite(),
    zoom: z.number().finite().min(MIN_BOARD_ZOOM).max(MAX_BOARD_ZOOM),
  })
  .strict();

/** Versioned serialisation, so an old viewport is rejected rather than guessed. */
export function encodeBoardViewport(viewport: BoardViewport): string {
  const safe = normalizeBoardViewport(viewport);
  return JSON.stringify({ version: BOARD_VIEWPORT_VERSION, ...safe });
}

/**
 * Parse a persisted viewport. Returns null for a missing, malformed or
 * out-of-range value; callers fall back to fitting the layout.
 */
export function decodeBoardViewport(raw: string | null | undefined): BoardViewport | null {
  if (typeof raw !== 'string' || raw.length === 0) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  const result = boardViewportSchema.safeParse(parsed);
  if (!result.success) return null;
  return { x: result.data.x, y: result.data.y, zoom: result.data.zoom };
}

/* ------------------------------------------------------------------ groups */

export interface BoardPoint {
  x: number;
  y: number;
}

export interface GroupAtPointOptions {
  /** Ids never considered a target: the dragged card and anything it carries. */
  exclude?: ReadonlySet<string>;
}

/**
 * The group frame containing a board point, or null.
 *
 * The frame edges count as inside. When frames overlap, the smallest area wins:
 * a nested group is the more specific target. Non-group nodes never match.
 */
export function groupAtPoint(
  nodes: readonly BoardNode[],
  point: BoardPoint,
  options: GroupAtPointOptions = {},
): BoardNode | null {
  const exclude = options.exclude;
  let match: BoardNode | null = null;
  let matchArea = Number.POSITIVE_INFINITY;

  for (const node of nodes) {
    if (node.kind !== 'group') continue;
    if (exclude !== undefined && exclude.has(node.id)) continue;

    const width = node.w ?? DEFAULT_GROUP_SIZE.width;
    const height = node.h ?? DEFAULT_GROUP_SIZE.height;
    if (point.x < node.x || point.x > node.x + width) continue;
    if (point.y < node.y || point.y > node.y + height) continue;

    const area = width * height;
    if (match === null || area < matchArea) {
      match = node;
      matchArea = area;
    }
  }

  return match;
}

/**
 * The centre of a card in board units. Groups and resized nodes use their
 * stored frame; every other card uses the kind's footprint in `NODE_SIZES`.
 */
export function cardCenter(node: BoardNode): BoardPoint {
  const fallback = NODE_SIZES[node.kind];
  const width = node.w ?? fallback.width;
  const height = node.h ?? fallback.height;
  return { x: node.x + width / 2, y: node.y + height / 2 };
}

/** The patch `useBoardLayout.updateNodes` accepts for group membership. */
export interface BoardParentPatch {
  id: string;
  patch: { parent: string | null };
}

/**
 * Join a group (`groupId`) or leave one (`null`). The null reaches the store as
 * a NULL column, so a reload does not bring the old group back.
 */
export function groupParentPatch(
  node: Pick<BoardNode, 'id'>,
  groupId: string | null,
): BoardParentPatch {
  return { id: node.id, patch: { parent: groupId } };
}

/** Breathing room on the left, right and bottom edges of a group frame. */
export const GROUP_CARD_INSET = 8;

/**
 * Top inset reserved for the group's rendered header: kicker, title and the
 * `N cards` line occupy roughly 76px, so 80px clears them with a small gap.
 */
export const GROUP_HEADER_INSET = 80;

/**
 * Push a card's top-left back inside a group frame. The top inset clears the
 * group header; the sides and bottom keep the tighter 8px margin. When the
 * frame is smaller than the card on an axis, the card is pinned to the
 * frame's top/left inset instead of being pushed out of the frame.
 */
export function clampCardIntoGroup(
  position: BoardPoint,
  group: Pick<BoardNode, 'x' | 'y' | 'w' | 'h'>,
  card: BoardCanvasSize,
  sideInset: number = GROUP_CARD_INSET,
  topInset: number = GROUP_HEADER_INSET,
): BoardPoint {
  const width = group.w ?? DEFAULT_GROUP_SIZE.width;
  const height = group.h ?? DEFAULT_GROUP_SIZE.height;
  const minX = group.x + sideInset;
  const minY = group.y + topInset;
  const maxX = group.x + width - sideInset - card.width;
  const maxY = group.y + height - sideInset - card.height;

  return {
    x: maxX < minX ? minX : Math.min(maxX, Math.max(minX, position.x)),
    y: maxY < minY ? minY : Math.min(maxY, Math.max(minY, position.y)),
  };
}

export function childNodes(nodes: readonly BoardNode[], groupId: string): BoardNode[] {
  return nodes.filter((node) => node.parent === groupId);
}

/**
 * The node and every descendant that belongs to a group, so one drag delta can
 * be applied to the group and its children at once (TASKS M4-04).
 */
export function moveGroupBy(
  nodes: readonly BoardNode[],
  groupId: string,
  dx: number,
  dy: number,
): BoardNode[] {
  if (dx === 0 && dy === 0) return [...nodes];

  const under = new Set<string>([groupId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const node of nodes) {
      if (node.parent !== undefined && under.has(node.parent) && !under.has(node.id)) {
        under.add(node.id);
        grew = true;
      }
    }
  }

  return nodes.map((node) =>
    under.has(node.id) ? { ...node, x: node.x + dx, y: node.y + dy } : node,
  );
}

/** Ids hidden because an ancestor group is collapsed. */
export function hiddenNodeIds(nodes: readonly BoardNode[]): Set<string> {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const hidden = new Set<string>();

  for (const node of nodes) {
    let parentId = node.parent;
    const seen = new Set<string>();
    while (parentId !== undefined && !seen.has(parentId)) {
      seen.add(parentId);
      const parent = byId.get(parentId);
      if (parent === undefined) break;
      if (parent.collapsed) {
        hidden.add(node.id);
        break;
      }
      parentId = parent.parent;
    }
  }

  return hidden;
}

/** DOM/tab order: top-to-bottom, then left-to-right, with the id as a tiebreak. */
export function visualOrder(nodes: readonly BoardNode[]): BoardNode[] {
  return [...nodes].sort((a, b) => a.y - b.y || a.x - b.x || a.id.localeCompare(b.id));
}

/* --------------------------------------------------------------- removing */

export interface BoardAfterRemoval {
  nodes: BoardNode[];
  edges: BoardEdge[];
}

/**
 * Removing a node drops every edge that touches it and unsticks direct
 * children from a removed group. Positions are kept.
 */
export function removeNodeFromBoard(
  nodes: readonly BoardNode[],
  edges: readonly BoardEdge[],
  nodeId: string,
): BoardAfterRemoval {
  return {
    nodes: nodes
      .filter((node) => node.id !== nodeId)
      .map((node) => {
        if (node.parent !== nodeId) return node;
        const next = { ...node };
        delete next.parent;
        return next;
      }),
    edges: edgesAfterNodeRemoval(edges, nodeId),
  };
}
