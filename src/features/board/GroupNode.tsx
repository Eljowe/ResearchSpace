/**
 * A group frame: a resizable, collapsible region that carries its children.
 *
 * The frame is sized by the canvas (React Flow node style), so the card fills
 * it. Collapsing hides the children; resizing previews live and is committed
 * once on release (TASKS M4-04).
 */

import { NodeResizer, type NodeProps } from '@xyflow/react';
import type { BoardNodeBox } from './boardUi';
import { DEFAULT_GROUP_SIZE, nodeAriaLabel, useBoardActions, type BoardFlowNode } from './boardUi';
import { NodeCard } from './NodeCard';

export const MIN_GROUP_WIDTH = 200;
export const MIN_GROUP_HEIGHT = 140;

/** Full frame of a group node, honouring the persisted size. */
export function groupBox(node: BoardFlowNode['data']['node']): BoardNodeBox {
  return {
    x: node.x,
    y: node.y,
    w: node.w ?? DEFAULT_GROUP_SIZE.width,
    h: node.h ?? DEFAULT_GROUP_SIZE.height,
  };
}

export function GroupNode({ data, selected }: NodeProps<BoardFlowNode>) {
  const actions = useBoardActions();
  const { node, title, meta, hiddenCount } = data;
  const box = groupBox(node);
  const collapsed = node.collapsed;

  return (
    <NodeCard
      node={node}
      variant="group"
      label={nodeAriaLabel('group', title)}
      title={title}
      selfFocusing
    >
      <NodeResizer
        isVisible={selected && !collapsed}
        minWidth={MIN_GROUP_WIDTH}
        minHeight={MIN_GROUP_HEIGHT}
        onResize={(_event, params) => {
          actions.previewGroupBox(node.id, {
            x: params.x,
            y: params.y,
            w: params.width,
            h: params.height,
          });
        }}
        onResizeEnd={(_event, params) => {
          actions.commitGroupBox(node.id, {
            x: params.x,
            y: params.y,
            w: params.width,
            h: params.height,
          });
        }}
      />
      <span className="board-node__kicker">
        <span className="board-node__dot" aria-hidden="true" />
        Group
        {collapsed ? <span className="board-node__flag">Collapsed</span> : null}
      </span>
      <span className="board-node__title">{title}</span>
      <span className="board-node__meta">{collapsed ? `${hiddenCount} hidden` : meta}</span>
      <span className="board-node__foot">
        <button
          type="button"
          className="board-group__toggle nodrag nopan"
          aria-expanded={!collapsed}
          onClick={() => actions.setCollapsed(node.id, !collapsed)}
        >
          {collapsed ? 'Show contents' : 'Hide contents'}
        </button>
        <span className="board-node__hint" aria-hidden="true">
          {box.w} × {box.h}
        </span>
      </span>
    </NodeCard>
  );
}
