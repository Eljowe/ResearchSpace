/**
 * Board layout state and persistence.
 *
 * Loads the whole board once per mount from the runtime's board store (SQLite
 * through `services/board.ts` on desktop, the in-memory repository in a
 * browser). Positions, group frames, collapse state and text bodies are written
 * after the existing 250 ms debounce; adding or removing a node and adding,
 * updating or removing an edge flush immediately. `flush()` also runs before
 * navigation so a pending drag is never lost (TASKS M4-06).
 *
 * A failed write keeps every dirty row and the edited layout on screen, and
 * sets `saveError` for the board's notice. `retry` re-attempts the write when the
 * board is ready, and reloads only after a load failure.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { BoardEdge, BoardNode, BoardViewport } from '../../lib/db/types';
import { messageFor } from '../../lib/errors';
import {
  createBoardStore,
  detachMissingReference,
  persistBoardChanges,
  type BoardChanges,
  type BoardStore,
} from '../../services/board';
import { DEFAULT_BOARD_VIEWPORT, normalizeBoardViewport, removeNodeFromBoard } from './boardModel';
import { registerPendingSave } from '../../services/pendingSaves';

export const BOARD_WRITE_DEBOUNCE_MS = 250;

export type BoardLoadStatus = 'loading' | 'ready' | 'error';

export interface BoardNodePatch {
  id: string;
  /**
   * `parent: null` clears group membership; every other field is a plain
   * board-node patch. The store receives the cleared parent as a NULL column.
   */
  patch: Omit<Partial<Omit<BoardNode, 'id'>>, 'parent'> & { parent?: string | null };
}

export interface BoardEdgePatch {
  id: string;
  patch: Partial<Omit<BoardEdge, 'id'>>;
}

export interface BoardLayoutState {
  nodes: BoardNode[];
  edges: BoardEdge[];
}

/** Resolves whether a paper/note node still points at a live library row. */
export interface BoardLayoutOptions {
  /** False while the persisted library list is still loading. */
  refsReady?: boolean;
  refExists?: (node: BoardNode) => boolean;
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
  /** Drops every node and edge through the store and starts from empty. */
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

const EMPTY_LAYOUT: BoardLayoutState = { nodes: [], edges: [] };

function changesFrom(
  layout: BoardLayoutState,
  dirtyNodes: ReadonlySet<string>,
  dirtyEdges: ReadonlySet<string>,
  deletedNodes: ReadonlySet<string>,
  deletedEdges: ReadonlySet<string>,
  viewport: BoardViewport | null,
  refExists: ((node: BoardNode) => boolean) | undefined,
): BoardChanges {
  return {
    deletedNodeIds: [...deletedNodes],
    deletedEdgeIds: [...deletedEdges],
    nodes: layout.nodes
      .filter((node) => dirtyNodes.has(node.id))
      .map((node) => detachMissingReference(node, refExists)),
    edges: layout.edges.filter((edge) => dirtyEdges.has(edge.id)),
    viewport,
  };
}

function hasWork(changes: BoardChanges): boolean {
  return (
    changes.deletedNodeIds.length > 0 ||
    changes.deletedEdgeIds.length > 0 ||
    changes.nodes.length > 0 ||
    changes.edges.length > 0 ||
    changes.viewport !== null
  );
}

export function useBoardLayout(
  store: BoardStore = createBoardStore(),
  options: BoardLayoutOptions = {},
): UseBoardLayoutResult {
  const storeRef = useRef(store);
  storeRef.current = store;
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const [status, setStatus] = useState<BoardLoadStatus>('loading');
  const [error, setError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [layout, setLayout] = useState<BoardLayoutState>(EMPTY_LAYOUT);
  const [initialViewport, setInitialViewport] = useState<BoardViewport | null>(null);
  const [viewport, setViewportState] = useState<BoardViewport>(DEFAULT_BOARD_VIEWPORT);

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
  /** Bumped on every local edit, so a write racing an edit cannot clear it. */
  const changeVersion = useRef(0);
  /** Serialises writes; each pass snapshots the dirty sets when it starts. */
  const writeChain = useRef<Promise<void>>(Promise.resolve());

  const scheduleRef = useRef<() => void>(() => {});
  const persistRef = useRef<() => void>(() => {});

  const schedule = useCallback((): void => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      persistRef.current();
    }, BOARD_WRITE_DEBOUNCE_MS);
  }, []);
  scheduleRef.current = schedule;

  const runPersist = useCallback(async (): Promise<void> => {
    if (statusRef.current !== 'ready') return;

    const version = changeVersion.current;
    const refExists =
      optionsRef.current.refsReady === true ? optionsRef.current.refExists : undefined;
    const changes = changesFrom(
      layoutRef.current,
      dirtyNodes.current,
      dirtyEdges.current,
      deletedNodes.current,
      deletedEdges.current,
      viewportDirty.current ? viewportRef.current : null,
      refExists,
    );
    if (!hasWork(changes)) return;

    const outcome = await persistBoardChanges(storeRef.current, changes);
    if (!outcome.ok) {
      // Keep every dirty row; the notice's Retry calls flush() again.
      setSaveError(outcome.error);
      return;
    }

    if (changeVersion.current !== version) {
      // An edit landed while the write was in flight: keep the sets and write
      // the newer state after the debounce instead of clearing it.
      scheduleRef.current();
      return;
    }

    for (const id of changes.deletedNodeIds) deletedNodes.current.delete(id);
    for (const id of changes.deletedEdgeIds) deletedEdges.current.delete(id);
    for (const node of changes.nodes) dirtyNodes.current.delete(node.id);
    for (const edge of changes.edges) dirtyEdges.current.delete(edge.id);
    if (changes.viewport !== null) viewportDirty.current = false;
    setSaveError(null);
  }, []);

  const persist = useCallback((): void => {
    writeChain.current = writeChain.current.then(() => runPersist());
  }, [runPersist]);
  persistRef.current = persist;

  const flush = useCallback((): void => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    persist();
  }, [persist]);

  /** `flush`, but resolves after the serialised writes have finished. */
  const flushAsync = useCallback(async (): Promise<void> => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    persist();
    await writeChain.current;
  }, [persist]);

  // Closing the window writes the pending layout, like leaving the board does.
  useEffect(() => registerPendingSave({ label: 'board:layout', flush: flushAsync }), [flushAsync]);

  useEffect(() => {
    let active = true;

    void (async () => {
      try {
        const state = await storeRef.current.load();
        if (!active) return;
        const nextLayout: BoardLayoutState = { nodes: state.nodes, edges: state.edges };
        layoutRef.current = nextLayout;
        setLayout(nextLayout);
        setInitialViewport(state.viewport);
        const nextViewport = state.viewport ?? DEFAULT_BOARD_VIEWPORT;
        viewportRef.current = nextViewport;
        setViewportState(nextViewport);
        setStatus('ready');
        setError(null);
      } catch (caught) {
        if (!active) return;
        setStatus('error');
        setError(messageFor(caught));
      }
    })();

    return () => {
      active = false;
    };
  }, []);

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
      changeVersion.current += 1;
      layoutRef.current = next;
      setLayout(next);
    },
    [],
  );

  const updateNodes = useCallback(
    (patches: readonly BoardNodePatch[]): void => {
      if (patches.length === 0) return;
      const byId = new Map(patches.map((patch) => [patch.id, patch.patch]));
      const nodes = layoutRef.current.nodes.map((node) => {
        const patch = byId.get(node.id);
        if (patch === undefined) return node;

        const { parent, ...rest } = patch;
        const next: BoardNode = { ...node, ...rest, id: node.id };
        if (parent === null) delete next.parent;
        else if (parent !== undefined) next.parent = parent;
        return next;
      });
      applyLayout(
        { ...layoutRef.current, nodes },
        patches.map((patch) => patch.id),
      );
      schedule();
    },
    [applyLayout, schedule],
  );

  const addNode = useCallback(
    (node: BoardNode): void => {
      const nodes = [
        ...layoutRef.current.nodes.filter((candidate) => candidate.id !== node.id),
        node,
      ];
      applyLayout({ ...layoutRef.current, nodes }, [node.id]);
      flush();
    },
    [applyLayout, flush],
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
      flush();
    },
    [applyLayout, flush],
  );

  const addEdge = useCallback(
    (edge: BoardEdge): void => {
      const edges = [
        ...layoutRef.current.edges.filter((candidate) => candidate.id !== edge.id),
        edge,
      ];
      applyLayout({ ...layoutRef.current, edges }, [], [edge.id]);
      flush();
    },
    [applyLayout, flush],
  );

  const updateEdge = useCallback(
    (id: string, patch: Partial<Omit<BoardEdge, 'id'>>): void => {
      const edges = layoutRef.current.edges.map((edge) =>
        edge.id === id ? { ...edge, ...patch, id: edge.id } : edge,
      );
      applyLayout({ ...layoutRef.current, edges }, [], [id]);
      flush();
    },
    [applyLayout, flush],
  );

  const removeEdge = useCallback(
    (id: string): void => {
      deletedEdges.current.add(id);
      dirtyEdges.current.delete(id);
      const edges = layoutRef.current.edges.filter((edge) => edge.id !== id);
      applyLayout({ ...layoutRef.current, edges }, []);
      flush();
    },
    [applyLayout, flush],
  );

  const setViewport = useCallback(
    (next: BoardViewport): void => {
      const safe = normalizeBoardViewport(next);
      viewportRef.current = safe;
      viewportDirty.current = true;
      changeVersion.current += 1;
      setViewportState(safe);
      schedule();
    },
    [schedule],
  );

  /**
   * The banner's Retry re-attempts a failed write and never reloads over the
   * user's edits. Only the load-failed screen reloads from the store.
   */
  const retry = useCallback((): void => {
    if (statusRef.current === 'ready') {
      flush();
      return;
    }

    setStatus('loading');
    setError(null);

    void (async () => {
      try {
        const state = await storeRef.current.load();
        if (timerRef.current !== null) {
          window.clearTimeout(timerRef.current);
          timerRef.current = null;
        }
        dirtyNodes.current.clear();
        dirtyEdges.current.clear();
        deletedNodes.current.clear();
        deletedEdges.current.clear();
        viewportDirty.current = false;
        changeVersion.current += 1;

        const nextLayout: BoardLayoutState = { nodes: state.nodes, edges: state.edges };
        layoutRef.current = nextLayout;
        setLayout(nextLayout);
        setInitialViewport(state.viewport);
        const nextViewport = state.viewport ?? DEFAULT_BOARD_VIEWPORT;
        viewportRef.current = nextViewport;
        setViewportState(nextViewport);
        setStatus('ready');
        setError(null);
        setSaveError(null);
      } catch (caught) {
        setStatus('error');
        setError(messageFor(caught));
      }
    })();
  }, [flush]);

  /**
   * The failed state's "Start with an empty board" action (UX section 16).
   *
   * The rows are deleted through the store rather than only dropped from
   * memory, so the next load really is empty. When the store is still failing -
   * the usual reason this screen is in the failed state - the board starts
   * empty for this session and the write error stays in the banner.
   */
  const clearBoard = useCallback((): void => {
    const store = storeRef.current;
    const current = layoutRef.current;

    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }

    dirtyNodes.current.clear();
    dirtyEdges.current.clear();
    deletedNodes.current.clear();
    deletedEdges.current.clear();
    viewportDirty.current = false;
    changeVersion.current += 1;

    layoutRef.current = EMPTY_LAYOUT;
    setLayout(EMPTY_LAYOUT);
    setStatus('ready');
    setError(null);

    void (async () => {
      try {
        const edges = current.edges.length > 0 ? current.edges : (await store.load()).edges;
        const nodes = current.nodes.length > 0 ? current.nodes : (await store.load()).nodes;
        for (const edge of edges) await store.deleteEdge(edge.id);
        for (const node of nodes) await store.deleteNode(node.id);
        setSaveError(null);
      } catch (caught) {
        setSaveError(messageFor(caught));
      }
    })();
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
