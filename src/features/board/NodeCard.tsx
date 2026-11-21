/**
 * The frame every board node shares: relation handles, the focusable card and
 * the remove button. Arrow keys nudge the node (or its group) while the card
 * holds focus; Enter activates it.
 */

import type { CSSProperties, KeyboardEvent, ReactNode } from 'react';
import { Handle, Position } from '@xyflow/react';
import type { BoardNode, BoardNodeKind } from '../../lib/db/types';
import { BOARD_NODE_LABELS, isNudgeKey } from './boardModel';
import { useBoardActions } from './boardUi';

export interface NodeCardProps {
  node: BoardNode;
  variant: BoardNodeKind;
  /** Accessible name: kind plus title (TASKS M4-05). */
  label: string;
  /** Plain title used in the remove button's name. */
  title: string;
  placeholder?: boolean;
  style?: CSSProperties;
  /** Enter or Space on the focused card. */
  activate?: () => void;
  /** Editable nodes put the tab stop on their own control instead. */
  selfFocusing?: boolean;
  children: ReactNode;
}

export function NodeCard({
  node,
  variant,
  label,
  title,
  placeholder = false,
  style,
  activate,
  selfFocusing = false,
  children,
}: NodeCardProps) {
  const actions = useBoardActions();

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (isNudgeKey(event.key)) {
      event.preventDefault();
      event.stopPropagation();
      actions.nudge(node.id, event.key);
      return;
    }
    if ((event.key === 'Enter' || event.key === ' ') && activate !== undefined) {
      event.preventDefault();
      activate();
    }
  };

  const classes = ['board-node', `board-node--${variant}`];
  if (placeholder) classes.push('board-node--placeholder');

  return (
    <div className={classes.join(' ')} data-board-node={node.id} style={style}>
      <Handle type="target" position={Position.Left} className="board-handle" />
      <Handle type="source" position={Position.Right} className="board-handle" />
      {selfFocusing ? (
        <div className="board-node__card board-node__card--editing">{children}</div>
      ) : (
        <div
          role="button"
          tabIndex={0}
          aria-label={label}
          className="board-node__card"
          onKeyDown={handleKeyDown}
        >
          {children}
        </div>
      )}
      <button
        type="button"
        className="board-node__remove nodrag nopan"
        aria-label={`Remove ${BOARD_NODE_LABELS[variant]} ${title}`}
        onClick={(event) => {
          event.stopPropagation();
          actions.remove(node.id);
        }}
      >
        ×
      </button>
    </div>
  );
}
