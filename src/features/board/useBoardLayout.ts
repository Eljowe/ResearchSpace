/**
 * Board layout state and persistence.
 *
 * Reads the layout from the repository once and writes changed rows after a
 * 250 ms debounce (TASKS M4-01). `flush()` writes synchronously and is called
 * before navigation so a pending drag is never lost (TASKS M4-06).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { BoardEdge, BoardNode, BoardViewport, Repository } from '../../lib/db/types';
import { messageFor } from '../../lib/errors';
import { DEFAULT_BOARD_VIEWPORT, normalizeBoardViewport, removeNodeFromBoard } from './boardModel';

export const BOARD_WRITE_DEBOUNCE_MS = 250;

export type BoardLoadStatus = 'ready' | 'error';

export interface BoardNodePatch {
  id: string;
  patch: Partial<Omit<BoardNode, 'id'>>;
}

export interface BoardEdgePatch {
  id: string;
  patch: Partial<Omit<BoardEdge, 'id'>>;
}

export interface BoardLayoutState {
  nodes: BoardNode[];
  edges: BoardEdge[];
}

export interface UseBoardLayoutResult {
  status: BoardLoadStatus;
  /** Read failure that leaves the board empty until retry. */
  error: string | null;
  /** Write failure that keeps the edited layout on screen while retrying. */
  saveError: string | null;
  nodes: BoardNode[];
  edges: BoardEdge[];
  /** Persisted viewport at mount; null means no layout has been saved yet. */
  initialViewport: BoardViewport | null;
  viewport: BoardViewport;
  retry(): void;
  /** Drops every node and edge through the repository and starts from empty. */
  clearBoard(): void;
  updateNodes(patches: readonly BoardNodePatch[]): void;
  addNode(node: BoardNode): void;
  removeNode(id: string): void;
  addEdge(edge: BoardEdge): void;
  updateEdge(id: string, patch: Partial<Omit<BoardEdge, 'id'>>): void;
  removeEdge(id: string): void;
  setViewport(viewport: BoardViewport): void;
  /** Write pending changes now; called before leaving the screen. */
  flush(): void;
}

interface BoardBoot {
  layout: BoardLayoutState;
  viewport: BoardViewport | null;
}

type BootResult = { ok: true; boot: BoardBoot } | { ok: false; error: string };

function errorMessage(error: unknown): string {
  return messageFor(error);
}

function readBoard(repo: Repository): BootResult {
  try {
    return {
      ok: true,
      boot: {
        layout: { nodes: repo.listBoardNodes(), edges: repo.listBoardEdges() },
        viewport: repo.getBoardViewport(),
      },
    };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

const EMPTY_LAYOUT: BoardLayoutState = { nodes: [], edges: [] };

export function useBoardLayout(repo: Repository): UseBoardLayoutResult {
  const [boot] = useState<BootResult>(() => readBoard(repo));
  const [layout, setLayout] = useState<BoardLayoutState>(() =>
    boot.ok ? boot.boot.layout : EMPTY_LAYOUT,
  );
  const [status, setStatus] = useState<BoardLoadStatus>(boot.ok ? 'ready' : 'error');
  const [error, setError] = useState<string | null>(boot.ok ? null : boot.error);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [initialViewport] = useState<BoardViewport | null>(() =>
    boot.ok ? boot.boot.viewport : null,
  );
  const [viewport, setViewportState] = useState<BoardViewport>(
    () => (boot.ok ? boot.boot.viewport : null) ?? DEFAULT_BOARD_VIEWPORT,
  );

  const repoRef = useRef(repo);
  repoRef.current = repo;

  const layoutRef = useRef<BoardLayoutState>(layout);
  const viewportRef = useRef<BoardViewport>(viewport);
  const statusRef = useRef<BoardLoadStatus>(status);
  statusRef.current = status;

  const timerRef = useRef<number | null>(null);
  const dirtyNodes = useRef(new Set<string>());
  const dirtyEdges = useRef(new Set<string>());
  const deletedNodes = useRef(new Set<string>());
  const deletedEdges = useRef(new Set<string>());
  const viewportDirty = useRef(false);

  const persist = useCallback((): void => {
    if (statusRef.current !== 'ready') return;
    const store = repoRef.current;

    try {
      for (const id of deletedNodes.current) store.deleteBoardNode(id);
      for (const id of deletedEdges.current) store.deleteBoardEdge(id);

      const nodes = layoutRef.current.nodes.filter((node) => dirtyNodes.current.has(node.id));
      if (nodes.length > 0) store.saveBoardNodes(nodes);

      const edges = layoutRef.current.edges.filter((edge) => dirtyEdges.current.has(edge.id));
      if (edges.length > 0) store.saveBoardEdges(edges);

      if (viewportDirty.current) {
        store.saveBoardViewport(viewportRef.current);
        viewportDirty.current = false;
      }

      deletedNodes.current.clear();
      deletedEdges.current.clear();
      dirtyNodes.current.clear();
      dirtyEdges.current.clear();
      setSaveError(null);
    } catch (caught) {
      // Keep the dirty sets so the next attempt can write them again.
      setSaveError(errorMessage(caught));
    }
  }, []);

  const schedule = useCallback((): void => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      persist();
    }, BOARD_WRITE_DEBOUNCE_MS);
  }, [persist]);

  const flush = useCallback((): void => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    persist();
  }, [persist]);

  useEffect(
    () => () => {
      flush();
    },
    [flush],
  );

  const applyLayout = useCallback(
    (next: BoardLayoutState, nodeIds: readonly string[], edgeIds: readonly string[] = []): void => {
      for (const id of nodeIds) {
        dirtyNodes.current.add(id);
        deletedNodes.current.delete(id);
      }
      for (const id of edgeIds) {
        dirtyEdges.current.add(id);
        deletedEdges.current.delete(id);
      }
      layoutRef.current = next;
      setLayout(next);
      schedule();
    },
    [schedule],
  );

  const updateNodes = useCallback(
    (patches: readonly BoardNodePatch[]): void => {
      if (patches.length === 0) return;
      const byId = new Map(patches.map((patch) => [patch.id, patch.patch]));
      const nodes = layoutRef.current.nodes.map((node) => {
        const patch = byId.get(node.id);
        return patch === undefined ? node : { ...node, ...patch, id: node.id };
      });
      applyLayout(
        { ...layoutRef.current, nodes },
        patches.map((patch) => patch.id),
      );
    },
    [applyLayout],
  );

  const addNode = useCallback(
    (node: BoardNode): void => {
      const nodes = [
        ...layoutRef.current.nodes.filter((candidate) => candidate.id !== node.id),
        node,
      ];
      applyLayout({ ...layoutRef.current, nodes }, [node.id]);
    },
    [applyLayout],
  );

  const removeNode = useCallback(
    (id: string): void => {
      const current = layoutRef.current;
      const next = removeNodeFromBoard(current.nodes, current.edges, id);
      const removedEdges = current.edges.filter(
        (edge) => !next.edges.some((candidate) => candidate.id === edge.id),
      );
      const detached = next.nodes.filter((node) => {
        const previous = current.nodes.find((candidate) => candidate.id === node.id);
        return previous !== undefined && previous.parent !== node.parent;
      });

      for (const edge of removedEdges) {
        deletedEdges.current.add(edge.id);
        dirtyEdges.current.delete(edge.id);
      }
      deletedNodes.current.add(id);
      dirtyNodes.current.delete(id);
      for (const node of detached) dirtyNodes.current.add(node.id);

      applyLayout(next, []);
    },
    [applyLayout],
  );

  const addEdge = useCallback(
    (edge: BoardEdge): void => {
      const edges = [
        ...layoutRef.current.edges.filter((candidate) => candidate.id !== edge.id),
        edge,
      ];
      applyLayout({ ...layoutRef.current, edges }, [], [edge.id]);
    },
    [applyLayout],
  );

  const updateEdge = useCallback(
    (id: string, patch: Partial<Omit<BoardEdge, 'id'>>): void => {
      const edges = layoutRef.current.edges.map((edge) =>
        edge.id === id ? { ...edge, ...patch, id: edge.id } : edge,
      );
      applyLayout({ ...layoutRef.current, edges }, [], [id]);
    },
    [applyLayout],
  );

  const removeEdge = useCallback(
    (id: string): void => {
      deletedEdges.current.add(id);
      dirtyEdges.current.delete(id);
      const edges = layoutRef.current.edges.filter((edge) => edge.id !== id);
      applyLayout({ ...layoutRef.current, edges }, []);
    },
    [applyLayout],
  );

  const setViewport = useCallback(
    (next: BoardViewport): void => {
      const safe = normalizeBoardViewport(next);
      viewportRef.current = safe;
      viewportDirty.current = true;
      setViewportState(safe);
      schedule();
    },
    [schedule],
  );

  const retry = useCallback((): void => {
    const result = readBoard(repoRef.current);
    if (!result.ok) {
      setStatus('error');
      setError(result.error);
      return;
    }

    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    dirtyNodes.current.clear();
    dirtyEdges.current.clear();
    deletedNodes.current.clear();
    deletedEdges.current.clear();
    viewportDirty.current = false;

    layoutRef.current = result.boot.layout;
    setLayout(result.boot.layout);
    setStatus('ready');
    setError(null);
    setSaveError(null);

    if (result.boot.viewport !== null) {
      viewportRef.current = result.boot.viewport;
      setViewportState(result.boot.viewport);
    }
  }, []);

  /**
   * The failed state's "Start with an empty board" action (UX section 16).
   *
   * The rows are deleted through the repository seam rather than only dropped
   * from memory, so the next load really is empty. When the repository is still
   * failing - the usual reason this screen is in the failed state - the board
   * starts empty for this session and the write error stays in the banner.
   */
  const clearBoard = useCallback((): void => {
    const store = repoRef.current;
    const current = layoutRef.current;

    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }

    try {
      const edges = current.edges.length > 0 ? current.edges : store.listBoardEdges();
      const nodes = current.nodes.length > 0 ? current.nodes : store.listBoardNodes();
      for (const edge of edges) store.deleteBoardEdge(edge.id);
      for (const node of nodes) store.deleteBoardNode(node.id);
    } catch (caught) {
      setSaveError(errorMessage(caught));
    }

    dirtyNodes.current.clear();
    dirtyEdges.current.clear();
    deletedNodes.current.clear();
    deletedEdges.current.clear();
    viewportDirty.current = false;

    layoutRef.current = EMPTY_LAYOUT;
    setLayout(EMPTY_LAYOUT);
    setStatus('ready');
    setError(null);
  }, []);

  return {
    status,
    error,
    saveError,
    nodes: layout.nodes,
    edges: layout.edges,
    initialViewport,
    viewport,
    retry,
    clearBoard,
    updateNodes,
    addNode,
    removeNode,
    addEdge,
    updateEdge,
    removeEdge,
    setViewport,
    flush,
  };
}
