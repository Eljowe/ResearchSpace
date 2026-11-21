/**
 * One board relation: a bezier edge whose label is also the menu trigger.
 *
 * The label button owns the menu anchor and gets focus back when the menu is
 * dismissed (TASKS M4-03).
 */

import { useRef } from 'react';
import { BaseEdge, EdgeLabelRenderer, getBezierPath, type EdgeProps } from '@xyflow/react';
import { BOARD_EDGE_LABELS } from './boardModel';
import { relationLabel, useBoardActions, type BoardFlowEdge } from './boardUi';
import { EdgeMenu } from './EdgeMenu';

export function RelationEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  data,
  selected,
}: EdgeProps<BoardFlowEdge>) {
  const actions = useBoardActions();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const edge = data?.edge;

  const [path, labelX, labelY] = getBezierPath({
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
  });

  if (edge === undefined) return null;

  const menuOpen = data?.menuOpen ?? false;
  const label = relationLabel(edge, BOARD_EDGE_LABELS[edge.kind]);
  const classes = ['board-edge'];
  if (selected) classes.push('board-edge--selected');

  const closeMenu = (): void => {
    actions.closeEdgeMenu();
    buttonRef.current?.focus();
  };

  return (
    <>
      <BaseEdge id={id} path={path} className={classes.join(' ')} />
      <EdgeLabelRenderer>
        <div
          className="board-edge__anchor nodrag nopan"
          style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}
        >
          <button
            ref={buttonRef}
            type="button"
            className="board-edge__label"
            aria-expanded={menuOpen}
            aria-haspopup="true"
            onClick={() => (menuOpen ? actions.closeEdgeMenu() : actions.openEdgeMenu(edge.id))}
          >
            {label}
          </button>
          {menuOpen ? <EdgeMenu edge={edge} onClosed={closeMenu} /> : null}
        </div>
      </EdgeLabelRenderer>
    </>
  );
}
