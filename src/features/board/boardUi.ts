/**
 * Shared board UI types, layout constants and the callback seam that custom
 * nodes and edges use to talk to the canvas. Kept out of the components so a
 * node renderer never has to import the canvas.
 */

import { createContext, useContext } from 'react';
import type { Edge, Node } from '@xyflow/react';
import type { BoardEdge, BoardEdgeKind, BoardNode, BoardNodeKind } from '../../lib/db/types';
import type { NudgeKey } from './boardModel';

export { DEFAULT_GROUP_SIZE, NODE_SIZES } from './boardModel';

/** One card the group picker may add, with its resolved display title. */
export interface BoardGroupCandidate {
  id: string;
  kind: BoardNodeKind;
  title: string;
}

export interface BoardNodeData extends Record<string, unknown> {
  node: BoardNode;
  /** Resolved display title, or the stored snapshot for a placeholder. */
  title: string;
  /** Two-line summary from the paper's abstract; empty for every other kind. */
  summary: string;
  /**
   * Quiet origin line: the previous title after a rename (`was: …`), else the
   * paper's URL or `doi:<doi>`; empty for notes, text and groups.
   */
  origin: string;
  /** Secondary line: authors for papers, a snippet for notes, children for groups. */
  meta: string;
  /** Paper reading status, when the node still resolves to a library source. */
  status: 'queued' | 'reading' | 'read' | 'archived' | null;
  /** A referenced paper or note is gone from the library. */
  placeholder: boolean;
  /** How many nodes a collapsed group is hiding. */
  hiddenCount: number;
  /** The card's group title when it has a parent; empty otherwise. */
  parentTitle: string;
  /** Direct and nested descendants, for the group's empty hint. */
  childCount: number;
  /** The pointer is over this group while a card is dragged. */
  dropTarget: boolean;
  /** Cards the group picker may add; empty for every non-group node. */
  groupCandidates: readonly BoardGroupCandidate[];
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
  /** Rename a paper or group card; an empty string clears the rename. */
  setTitle(id: string, title: string): void;
  setCollapsed(id: string, collapsed: boolean): void;
  /** Join a group, or leave the current one with `null`. */
  setParent(id: string, parentId: string | null): void;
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
