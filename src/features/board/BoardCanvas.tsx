/**
 * The board canvas: a controlled React Flow instance fed by `buildBoardGraph`.
 *
 * Node positions are previewed while dragging and committed once on release;
 * a group drag previews its whole subtree through `moveGroupBy`. The standalone
 * instance is captured in `onInit` (no provider) so the page can fit the view.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import {
  ReactFlow,
  type Connection,
  type EdgeChange,
  type EdgeTypes,
  type Node,
  type NodeChange,
  type NodeDimensionChange,
  type NodeTypes,
  type ReactFlowInstance,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import type { BoardEdge, BoardNode, BoardViewport } from '../../lib/db/types';
import { buildBoardGraph, type BoardGraphRefs } from './boardGraph';
import {
  canConnect,
  MAX_BOARD_ZOOM,
  MIN_BOARD_ZOOM,
  moveGroupBy,
  type BoardCanvasSize,
} from './boardModel';
import { GroupNode } from './GroupNode';
import { NoteNode } from './NoteNode';
import { PaperNode } from './PaperNode';
import { RelationEdge } from './RelationEdge';
import { TextNode } from './TextNode';
import {
  useBoardActions,
  type BoardFlowEdge,
  type BoardFlowNode,
  type BoardNodeBox,
} from './boardUi';

/* The node components all read `BoardFlowNode`; the map itself is untyped. */
const NODE_TYPES = {
  paper: PaperNode,
  note: NoteNode,
  text: TextNode,
  group: GroupNode,
} as NodeTypes;

const EDGE_TYPES = { relation: RelationEdge } as EdgeTypes;

export interface BoardCanvasProps {
  nodes: readonly BoardNode[];
  edges: readonly BoardEdge[];
  viewport: BoardViewport;
  initialViewport: BoardViewport | null;
  previewGroupBox: Readonly<Record<string, BoardNodeBox>>;
  openEdgeId: string | null;
  refs: BoardGraphRefs;
  onInit(instance: ReactFlowInstance<BoardFlowNode, BoardFlowEdge>): void;
  onCanvasSize(size: BoardCanvasSize): void;
  onViewportChange(viewport: BoardViewport): void;
  onCommitPosition(id: string, x: number, y: number): void;
  onConnect(from: string, to: string): void;
}

interface DragPreview {
  id: string;
  x: number;
  y: number;
  dx: number;
  dy: number;
}

type NodeSize = { width: number; height: number };

export function BoardCanvas({
  nodes,
  edges,
  viewport,
  initialViewport,
  previewGroupBox,
  openEdgeId,
  refs,
  onInit,
  onCanvasSize,
  onViewportChange,
  onCommitPosition,
  onConnect,
}: BoardCanvasProps) {
  const actions = useBoardActions();
  const wrapRef = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<DragPreview | null>(null);
  const [nodeSizes, setNodeSizes] = useState<Record<string, NodeSize>>({});
  const [selectedNodeIds, setSelectedNodeIds] = useState<ReadonlySet<string>>(new Set());
  const [selectedEdgeIds, setSelectedEdgeIds] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    const element = wrapRef.current;
    if (element === null) return;

    const measure = (): void => {
      onCanvasSize({ width: element.clientWidth, height: element.clientHeight });
    };
    measure();

    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [onCanvasSize]);

  useEffect(() => {
    if (openEdgeId === null) return;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') actions.closeEdgeMenu();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [actions, openEdgeId]);

  /**
   * React Flow's drag suppresses the native focus, so clicking a card leaves
   * focus on the document body and the card's own Enter handler never runs.
   * Move focus to the card on press; interactive children keep their own focus.
   */
  const focusCardOnPress = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.closest('button, a, input, textarea, select, [contenteditable="true"]') !== null) {
      return;
    }
    const nodeElement = target.closest('.react-flow__node');
    if (nodeElement === null) return;
    const card = nodeElement.querySelector<HTMLElement>('.board-node__card[tabindex]');
    card?.focus({ preventScroll: true });
  };

  /**
   * Enter/Space opens the node whose wrapper holds focus, the same action the
   * inner card performs. The card's handler runs first and prevents the default
   * for its own keys; this covers focus that lands on React Flow's wrapper.
   */
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest('button, a, input, textarea, select, [contenteditable="true"]') !== null) {
        return;
      }
      const nodeElement = target.closest('.react-flow__node');
      if (nodeElement === null) return;
      const id = nodeElement.getAttribute('data-id');
      if (id === null) return;
      const node = nodes.find((candidate) => candidate.id === id);
      if (node === undefined) return;
      event.preventDefault();
      event.stopPropagation();
      actions.open(node);
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [actions, nodes]);

  /** Nodes with the drag preview applied; the stored layout stays untouched. */
  const previewNodes = useMemo((): readonly BoardNode[] => {
    if (drag === null) return nodes;
    const stored = nodes.find((candidate) => candidate.id === drag.id);
    if (stored === undefined) return nodes;
    if (stored.kind === 'group') return moveGroupBy(nodes, drag.id, drag.dx, drag.dy);
    return nodes.map((candidate) =>
      candidate.id === drag.id ? { ...candidate, x: drag.x, y: drag.y } : candidate,
    );
  }, [drag, nodes]);

  const graph = useMemo(
    () => buildBoardGraph(previewNodes, edges, { viewport, previewGroupBox, openEdgeId, refs }),
    [edges, openEdgeId, previewGroupBox, previewNodes, refs, viewport],
  );

  /**
   * Controlled selection: React Flow only reports changes, the props decide.
   *
   * The last measured size is attached to every rebuilt node: `adoptUserNodes`
   * resets `measured` (and the handle bounds with it) whenever a node object's
   * identity changes, and an unmeasured node renders `visibility: hidden`.
   * Since a drag frame rebuilds every node, without this the whole board blinks
   * out until React Flow measures it again.
   */
  const flowNodes = useMemo(
    () =>
      graph.flowNodes.map((node) => {
        const size = nodeSizes[node.id];
        return {
          ...node,
          ...(size === undefined ? {} : { measured: size }),
          selected: selectedNodeIds.has(node.id),
        };
      }),
    [graph.flowNodes, nodeSizes, selectedNodeIds],
  );

  const flowEdges = useMemo(
    () =>
      graph.flowEdges.map((edge) => ({
        ...edge,
        selected: selectedEdgeIds.has(edge.id),
      })),
    [graph.flowEdges, selectedEdgeIds],
  );

  const onNodesChange = useCallback((changes: NodeChange<BoardFlowNode>[]): void => {
    const selection = changes.filter((change) => change.type === 'select');
    if (selection.length > 0) {
      setSelectedNodeIds((current) => {
        const next = new Set(current);
        for (const change of selection) {
          if (change.selected) next.add(change.id);
          else next.delete(change.id);
        }
        return next;
      });
    }

    // React Flow reports a node's measured size when it (re)measures it; keep
    // the latest size so `flowNodes` can carry it across identity rebuilds.
    const dimensions = changes.filter(
      (change): change is NodeDimensionChange => change.type === 'dimensions',
    );
    if (dimensions.length === 0) return;

    setNodeSizes((current) => {
      let next: Record<string, NodeSize> | null = null;
      for (const change of dimensions) {
        const size = change.dimensions;
        if (size === undefined) continue;
        const previous = current[change.id];
        if (previous?.width === size.width && previous.height === size.height) continue;
        next ??= { ...current };
        next[change.id] = { width: size.width, height: size.height };
      }
      return next ?? current;
    });
  }, []);

  const onEdgesChange = useCallback((changes: EdgeChange<BoardFlowEdge>[]): void => {
    const selection = changes.filter((change) => change.type === 'select');
    if (selection.length === 0) return;
    setSelectedEdgeIds((current) => {
      const next = new Set(current);
      for (const change of selection) {
        if (change.selected) next.add(change.id);
        else next.delete(change.id);
      }
      return next;
    });
  }, []);

  const isValidConnection = useCallback(
    (connection: Connection | BoardFlowEdge): boolean =>
      canConnect(
        connection.source,
        connection.target,
        edges.map((edge) => ({ from: edge.from, to: edge.to })),
      ).ok,
    [edges],
  );

  const startDrag = useCallback(
    (_event: unknown, node: Node): void => {
      const stored = nodes.find((candidate) => candidate.id === node.id);
      if (stored === undefined) return;
      setDrag({
        id: node.id,
        x: node.position.x,
        y: node.position.y,
        dx: node.position.x - stored.x,
        dy: node.position.y - stored.y,
      });
    },
    [nodes],
  );

  const moveDrag = useCallback(
    (event: unknown, node: Node): void => {
      startDrag(event, node);
    },
    [startDrag],
  );

  const endDrag = useCallback(
    (_event: unknown, node: Node): void => {
      setDrag(null);
      onCommitPosition(node.id, node.position.x, node.position.y);
    },
    [onCommitPosition],
  );

  const viewportProps =
    initialViewport === null
      ? { fitView: true, fitViewOptions: { padding: 0.24, maxZoom: 1 } }
      : { defaultViewport: initialViewport };

  return (
    <div className="board-flow" ref={wrapRef} onPointerDownCapture={focusCardOnPress}>
      <ReactFlow<BoardFlowNode, BoardFlowEdge>
        {...viewportProps}
        nodes={flowNodes}
        edges={flowEdges}
        nodeTypes={NODE_TYPES}
        edgeTypes={EDGE_TYPES}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        minZoom={MIN_BOARD_ZOOM}
        maxZoom={MAX_BOARD_ZOOM}
        onInit={onInit}
        onMoveEnd={(_event, next) => onViewportChange({ x: next.x, y: next.y, zoom: next.zoom })}
        onNodeDragStart={startDrag}
        onNodeDrag={moveDrag}
        onNodeDragStop={endDrag}
        isValidConnection={isValidConnection}
        onConnect={(connection) => {
          if (connection.source === null || connection.target === null) return;
          onConnect(connection.source, connection.target);
        }}
        onPaneClick={actions.closeEdgeMenu}
        nodesFocusable={false}
        edgesFocusable={false}
        deleteKeyCode={null}
        proOptions={{ hideAttribution: true }}
      />
    </div>
  );
}
