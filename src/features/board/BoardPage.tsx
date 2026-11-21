/**
 * The board screen: header actions, load/save states and the canvas.
 *
 * All persistence decisions live in `useBoardLayout`; this page owns only the
 * transient UI state (group resize preview, open relation menu, canvas size)
 * and wires the callbacks the nodes and edges use through context.
 */

import { useCallback, useMemo, useRef, useState } from 'react';
import { ResetIcon } from '../../components/Icons';
import { repository } from '../../db/memory';
import type { BoardEdge, BoardNode } from '../../lib/db/types';
import type { ReactFlowInstance } from '@xyflow/react';
import { AddNodeMenu, useBoardAdd } from './AddNode';
import { BoardCanvas } from './BoardCanvas';
import type { BoardGraphRefs } from './boardGraph';
import {
  canConnect,
  filterBoardEdgesForNodes,
  filterBoardNodesByProject,
  isNudgeKey,
  moveGroupBy,
  nudgePosition,
  type BoardCanvasSize,
} from './boardModel';
import {
  BoardActionsContext,
  newBoardId,
  NODE_SIZES,
  type BoardActions,
  type BoardFlowEdge,
  type BoardFlowNode,
  type BoardNodeBox,
} from './boardUi';
import { useBoardLayout } from './useBoardLayout';
import { useOpenNode } from './useOpenNode';
import { useProjects } from '../projects/projectStore';

export default function BoardPage() {
  const layout = useBoardLayout(repository);
  const projects = useProjects();
  const activeProjectId = projects.activeId;
  const [previewGroupBox, setPreviewGroupBox] = useState<Record<string, BoardNodeBox>>({});
  const [openEdgeId, setOpenEdgeId] = useState<string | null>(null);
  const [canvasSize, setCanvasSize] = useState<BoardCanvasSize>({ width: 0, height: 0 });
  const [confirmEmpty, setConfirmEmpty] = useState(false);
  const instanceRef = useRef<ReactFlowInstance<BoardFlowNode, BoardFlowEdge> | null>(null);

  const sources = useMemo(() => repository.listSources(), []);
  const notes = useMemo(() => repository.listNotes(), []);

  const refs = useMemo((): BoardGraphRefs => {
    const bySource = new Map(sources.map((source) => [source.id, source]));
    const byNote = new Map(notes.map((note) => [note.id, note]));
    return {
      source: (id) => bySource.get(id),
      note: (id) => byNote.get(id),
    };
  }, [sources, notes]);

  const { nodes, edges } = layout;
  const updateNodes = layout.updateNodes;

  // Scope is a filter, not a copy: unfiled nodes are visible everywhere, and an
  // edge survives only while both of its endpoints are visible.
  const visibleNodes = useMemo(
    () => filterBoardNodesByProject(nodes, activeProjectId),
    [nodes, activeProjectId],
  );

  const visibleEdges = useMemo(
    () => filterBoardEdgesForNodes(edges, visibleNodes),
    [edges, visibleNodes],
  );

  /** Writes only the nodes whose identity changed in a reordered copy. */
  const commitMoved = useCallback(
    (next: readonly BoardNode[]): void => {
      const patches = next.flatMap((candidate, index) =>
        candidate === nodes[index]
          ? []
          : [{ id: candidate.id, patch: { x: candidate.x, y: candidate.y } }],
      );
      updateNodes(patches);
    },
    [nodes, updateNodes],
  );

  const commitPosition = useCallback(
    (id: string, x: number, y: number): void => {
      const node = nodes.find((candidate) => candidate.id === id);
      if (node === undefined) return;
      const dx = x - node.x;
      const dy = y - node.y;
      if (dx === 0 && dy === 0) return;

      commitMoved(
        node.kind === 'group'
          ? moveGroupBy(nodes, id, dx, dy)
          : nodes.map((candidate) => (candidate.id === id ? { ...candidate, x, y } : candidate)),
      );
    },
    [commitMoved, nodes],
  );

  const open = useOpenNode(layout.flush);

  const actions = useMemo((): BoardActions => {
    const nudge = (id: string, key: string): void => {
      if (!isNudgeKey(key)) return;
      const node = nodes.find((candidate) => candidate.id === id);
      if (node === undefined) return;
      const moved = nudgePosition({ x: node.x, y: node.y }, key);
      commitPosition(id, moved.x, moved.y);
    };

    return {
      open,
      nudge,
      remove: layout.removeNode,
      setBody: (id, body) => layout.updateNodes([{ id, patch: { body } }]),
      setCollapsed: (id, collapsed) => layout.updateNodes([{ id, patch: { collapsed } }]),
      previewGroupBox: (id, box) => {
        setPreviewGroupBox((current) => ({ ...current, [id]: box }));
      },
      commitGroupBox: (id, box) => {
        layout.updateNodes([{ id, patch: { x: box.x, y: box.y, w: box.w, h: box.h } }]);
        setPreviewGroupBox((current) => {
          const next = { ...current };
          delete next[id];
          return next;
        });
      },
      openEdgeMenu: setOpenEdgeId,
      closeEdgeMenu: () => setOpenEdgeId(null),
      setEdgeKind: (id, kind) => layout.updateEdge(id, { kind }),
      setEdgeLabel: (id, label) => layout.updateEdge(id, { label }),
      removeEdge: (id) => {
        layout.removeEdge(id);
        setOpenEdgeId((current) => (current === id ? null : current));
      },
    };
  }, [commitPosition, layout, nodes, open]);

  const focusNode = useCallback((node: BoardNode): void => {
    const instance = instanceRef.current;
    if (instance === null) return;
    const size = NODE_SIZES[node.kind];
    void instance.setCenter(node.x + size.width / 2, node.y + size.height / 2, {
      zoom: 1,
      duration: 250,
    });
  }, []);

  const add = useBoardAdd({
    nodes: visibleNodes,
    sources,
    notes,
    viewport: layout.viewport,
    canvas: canvasSize,
    projectId: activeProjectId,
    addNode: layout.addNode,
    focusNode,
  });

  const connect = useCallback(
    (from: string, to: string): void => {
      const existing = edges.map((edge) => ({ from: edge.from, to: edge.to }));
      if (!canConnect(from, to, existing).ok) return;
      const edge: BoardEdge = { id: newBoardId('edge'), from, to, kind: 'related' };
      layout.addEdge(edge);
    },
    [edges, layout],
  );

  const handleCanvasSize = useCallback((size: BoardCanvasSize): void => {
    setCanvasSize((current) =>
      current.width === size.width && current.height === size.height ? current : size,
    );
  }, []);

  const fitView = (): void => {
    void instanceRef.current?.fitView({ padding: 0.24, maxZoom: 1, duration: 250 });
  };

  const isEmpty = visibleNodes.length === 0;

  return (
    <div className="board">
      <div className="page__head">
        <div className="page__head-main">
          <p className="eyebrow">Board</p>
          <h1 className="page__title">Spatial canvas</h1>
          <p className="page__sub">
            Connect papers, notes and thoughts; positions and relations are saved as you go.
          </p>
        </div>
        <div className="page__actions">
          <AddNodeMenu
            nodes={visibleNodes}
            sources={sources}
            notes={notes}
            canAdd={add.canAdd}
            onAdd={add.add}
          />
          <button type="button" className="btn" onClick={fitView} disabled={isEmpty}>
            <ResetIcon size={14} />
            Fit
          </button>
        </div>
      </div>

      {layout.saveError !== null ? (
        <div className="board-banner" role="alert">
          <span>Changes are not saving: {layout.saveError}</span>
          <button type="button" className="btn" onClick={layout.retry}>
            Retry
          </button>
        </div>
      ) : null}

      {layout.status === 'error' ? (
        <div className="board__error" role="alert">
          <h2 className="board__error-title">The board could not be loaded</h2>
          <p className="board__error-text">{layout.error}</p>
          <div className="form-row">
            <button type="button" className="btn" onClick={layout.retry}>
              Try again
            </button>
            {confirmEmpty ? (
              <>
                <button
                  type="button"
                  className="btn btn--primary"
                  onClick={() => {
                    layout.clearBoard();
                    setConfirmEmpty(false);
                  }}
                >
                  Start empty
                </button>
                <button
                  type="button"
                  className="btn btn--ghost"
                  onClick={() => setConfirmEmpty(false)}
                >
                  Cancel
                </button>
              </>
            ) : (
              <button type="button" className="btn" onClick={() => setConfirmEmpty(true)}>
                Start with an empty board
              </button>
            )}
          </div>
          {confirmEmpty ? (
            <p className="board__error-text">This deletes every saved card and relation.</p>
          ) : null}
        </div>
      ) : (
        <div className="board__canvas">
          <BoardActionsContext.Provider value={actions}>
            <BoardCanvas
              nodes={visibleNodes}
              edges={visibleEdges}
              viewport={layout.viewport}
              initialViewport={layout.initialViewport}
              previewGroupBox={previewGroupBox}
              openEdgeId={openEdgeId}
              refs={refs}
              onInit={(instance) => {
                instanceRef.current = instance;
              }}
              onCanvasSize={handleCanvasSize}
              onViewportChange={layout.setViewport}
              onCommitPosition={commitPosition}
              onConnect={connect}
            />
          </BoardActionsContext.Provider>

          {isEmpty ? (
            <div className="board__empty" role="status">
              <p className="board__empty-title">Your board is empty</p>
              <p className="board__empty-text">
                Add a paper, a note or a text card to start arranging the argument.
              </p>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
