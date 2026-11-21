/**
 * Shared board UI types, layout constants and the callback seam that custom
 * nodes and edges use to talk to the canvas. Kept out of the components so a
 * node renderer never has to import the canvas.
 */

import { createContext, useContext } from 'react';
import type { Edge, Node } from '@xyflow/react';
import type { BoardEdge, BoardEdgeKind, BoardNode, BoardNodeKind } from '../../lib/db/types';
import type { BoardCanvasSize, NudgeKey } from './boardModel';

export interface BoardNodeData extends Record<string, unknown> {
  node: BoardNode;
  /** Resolved display title, or the stored snapshot for a placeholder. */
  title: string;
  /** Secondary line: authors for papers, a snippet for notes, children for groups. */
  meta: string;
  /** Paper reading status, when the node still resolves to a library source. */
  status: 'queued' | 'reading' | 'read' | 'archived' | null;
  /** A referenced paper or note is gone from the library. */
  placeholder: boolean;
  /** How many nodes a collapsed group is hiding. */
  hiddenCount: number;
}

export type BoardFlowNode = Node<BoardNodeData, BoardNodeKind>;

export interface BoardEdgeData extends Record<string, unknown> {
  edge: BoardEdge;
  /** The relation menu is anchored on this edge. */
  menuOpen: boolean;
}

export type BoardFlowEdge = Edge<BoardEdgeData, 'relation'>;

export interface BoardNodeBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Board-unit footprint used to centre a new node and to size group frames. */
export const NODE_SIZES: Readonly<Record<BoardNodeKind, BoardCanvasSize>> = {
  paper: { width: 260, height: 156 },
  note: { width: 236, height: 120 },
  text: { width: 232, height: 132 },
  group: { width: 360, height: 260 },
};

export const DEFAULT_GROUP_SIZE: BoardCanvasSize = { width: 360, height: 260 };

/** UUIDv7 arrives with the Rust shell; the browser fallback uses a v4 id. */
export function newBoardId(prefix: string): string {
  const source = globalThis.crypto;
  if (source !== undefined && typeof source.randomUUID === 'function') {
    return source.randomUUID();
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface BoardActions {
  /** Flush persistence and open the paper or note behind a node. */
  open(node: BoardNode): void;
  /** Arrow-key nudge; a group carries its children along. */
  nudge(id: string, key: NudgeKey): void;
  remove(id: string): void;
  setBody(id: string, body: string): void;
  setCollapsed(id: string, collapsed: boolean): void;
  /** Live group resize preview (not persisted until committed). */
  previewGroupBox(id: string, box: BoardNodeBox): void;
  commitGroupBox(id: string, box: BoardNodeBox): void;
  openEdgeMenu(id: string): void;
  closeEdgeMenu(): void;
  setEdgeKind(id: string, kind: BoardEdgeKind): void;
  setEdgeLabel(id: string, label: string): void;
  removeEdge(id: string): void;
}

export const BoardActionsContext = createContext<BoardActions | null>(null);

export function useBoardActions(): BoardActions {
  const actions = useContext(BoardActionsContext);
  if (actions === null) {
    throw new Error('Board node rendered outside BoardActionsContext.');
  }
  return actions;
}

/** `Paper: Sparse routing`, used as the focusable card's accessible name. */
export function nodeAriaLabel(kind: BoardNodeKind, title: string): string {
  return `${kind}: ${title}`;
}

/** The visible edge text: a custom label wins over the relation kind. */
export function relationLabel(edge: BoardEdge, kindLabel: string): string {
  const label = (edge.label ?? '').trim();
  return label.length > 0 ? label : kindLabel;
}

/** Groups show their frame size; other nodes let CSS decide. */
export function groupStyle(box: BoardNodeBox): { width: number; height: number } {
  return { width: box.w, height: box.h };
}
