/**
 * The frame every board node shares: relation handles, the focusable card and
 * the remove control. Removal is a two-step inline confirmation in the card's
 * footer, so a stray click cannot destroy a card, its edges and its layout.
 * Arrow keys nudge the node (or its group) while the card holds focus; Enter
 * activates it.
 */

import {
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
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
  /** Title of the group this card belongs to, when it has a parent. */
  parentGroup?: string | null;
  /** A dragged card is over this group frame. */
  dropTarget?: boolean;
  style?: CSSProperties;
  /** Enter or Space on the focused card. */
  activate?: () => void;
  /** Editable nodes put the tab stop on their own control instead. */
  selfFocusing?: boolean;
  children: ReactNode;
}

/** A completed press; `moved` marks a drag, which must never open the card. */
interface PointerRelease {
  at: number;
  moved: boolean;
}

/** Pointer travel under this many pixels still counts as a click, not a drag. */
const DRAG_SLOP = 4;

/** Both presses of a double-click land inside this window. */
const DOUBLE_CLICK_WINDOW_MS = 600;

export interface NodeRenameProps {
  /** The stored override; '' means the card follows the live title. */
  value: string;
  /** Ghost text while the field is empty: the title the card falls back to. */
  placeholder: string;
  /** Accessible name, e.g. `Rename Sparse routing`. */
  label: string;
  onCommit(title: string): void;
  onCancel(): void;
}

/**
 * The inline rename field that takes the title's place on a card. Enter or blur
 * commits, Escape restores; every key stops here so the card's nudge and
 * activate handler never sees an arrow or an Enter typed into the field.
 * Closing by key puts focus back on the card, never on `<body>`.
 */
export function NodeRename({ value, placeholder, label, onCommit, onCancel }: NodeRenameProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const settled = useRef(false);

  useEffect(() => {
    const input = inputRef.current;
    if (input === null) return;
    input.focus();
    input.select();
  }, []);

  const settle = (commit: boolean, next: string): void => {
    if (settled.current) return;
    settled.current = true;
    const input = inputRef.current;
    // A key closed the field; a blur means the pointer already settled focus
    // somewhere else, so that choice is kept. The card's own button outlives
    // the field, so it can take focus back before the title returns.
    const card =
      input === null || document.activeElement !== input
        ? null
        : input.closest<HTMLElement>('.board-node__card');
    const focusTarget = card !== null && card.tabIndex >= 0 ? card : null;
    if (commit) onCommit(next);
    else onCancel();
    focusTarget?.focus();
  };

  return (
    <input
      ref={inputRef}
      type="text"
      className="board-node__rename nodrag nopan"
      aria-label={label}
      defaultValue={value}
      placeholder={placeholder}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.key === 'Enter') {
          event.preventDefault();
          settle(true, event.currentTarget.value);
          return;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          settle(false, event.currentTarget.value);
        }
      }}
      onBlur={(event) => {
        settle(true, event.currentTarget.value);
      }}
    />
  );
}

/** The inline removal prompt; a group promises to keep its cards on the board. */
export function removeConfirmPrompt(variant: BoardNodeKind): string {
  return variant === 'group'
    ? 'Remove this group? Its cards stay on the board.'
    : 'Remove this card?';
}

export function NodeCard({
  node,
  variant,
  label,
  title,
  placeholder = false,
  parentGroup = null,
  dropTarget = false,
  style,
  activate,
  selfFocusing = false,
  children,
}: NodeCardProps) {
  const actions = useBoardActions();
  const [confirming, setConfirming] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const returnFocusRef = useRef(false);
  const pointerStart = useRef<{ x: number; y: number } | null>(null);
  const releases = useRef<PointerRelease[]>([]);

  useEffect(() => {
    if (confirming) {
      cancelRef.current?.focus();
      return;
    }
    if (returnFocusRef.current) {
      returnFocusRef.current = false;
      triggerRef.current?.focus();
    }
  }, [confirming]);

  const cancelRemove = (): void => {
    returnFocusRef.current = true;
    setConfirming(false);
  };

  const confirmRemove = (): void => {
    setConfirming(false);
    actions.remove(node.id);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (confirming && event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancelRemove();
      return;
    }
    if (confirming) return;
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

  /**
   * The confirm row lives inside the card, so its keys must not reach the
   * card's activate/nudge handler: Enter belongs to the focused button.
   */
  const handleConfirmKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancelRemove();
      return;
    }
    if (event.key === 'Enter' || event.key === ' ' || isNudgeKey(event.key)) {
      event.stopPropagation();
    }
  };

  /** Escape cancels from anywhere on the card, including a self-focusing input. */
  const handleRootKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (!confirming || event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    cancelRemove();
  };

  /**
   * React Flow starts a drag on press and d3 suppresses the click that ends it,
   * but not the browser's dblclick. Remember whether each completed press
   * moved, so a double-click that contains a drag never opens the card.
   */
  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    pointerStart.current = { x: event.clientX, y: event.clientY };
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>): void => {
    const start = pointerStart.current;
    pointerStart.current = null;
    if (start === null) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    const moved = dx * dx + dy * dy > DRAG_SLOP * DRAG_SLOP;
    releases.current = [...releases.current, { at: performance.now(), moved }].slice(-2);
  };

  const handleDoubleClick = (event: ReactMouseEvent<HTMLDivElement>): void => {
    if (activate === undefined) return;
    const target = event.target;
    if (
      target instanceof Element &&
      target.closest('button, a, input, textarea, select, [contenteditable="true"]') !== null
    ) {
      return;
    }
    const now = performance.now();
    const recent = releases.current.filter((release) => now - release.at <= DOUBLE_CLICK_WINDOW_MS);
    if (recent.some((release) => release.moved)) return;
    activate();
  };

  const classes = ['board-node', `board-node--${variant}`];
  if (placeholder) classes.push('board-node--placeholder');
  if (dropTarget && variant === 'group') classes.push('board-node--group--drop');

  const cardClasses = ['board-node__card'];
  if (selfFocusing) cardClasses.push('board-node__card--editing');
  if (confirming) cardClasses.push('board-node__card--confirming');

  const confirmRow = confirming ? (
    <div
      className="board-node__confirm nodrag nopan"
      role="group"
      aria-label={`Remove ${BOARD_NODE_LABELS[variant]} ${title}`}
      onKeyDown={handleConfirmKeyDown}
    >
      <p className="board-node__confirm-copy">{removeConfirmPrompt(variant)}</p>
      <div className="board-node__confirm-actions">
        <button type="button" className="board-node__confirm-remove" onClick={confirmRemove}>
          Remove
        </button>
        <button
          ref={cancelRef}
          type="button"
          className="board-node__confirm-cancel"
          onClick={cancelRemove}
        >
          Cancel
        </button>
      </div>
    </div>
  ) : null;

  const membershipRow =
    parentGroup !== null && parentGroup.length > 0 ? (
      <span className="board-node__membership">
        <span className="board-node__membership-name">In “{parentGroup}”</span>
        <button
          type="button"
          className="board-node__ungroup nodrag nopan"
          title={`Remove ${title} from ${parentGroup}`}
          onClick={(event) => {
            event.stopPropagation();
            actions.setParent(node.id, null);
          }}
          onKeyDown={(event) => {
            event.stopPropagation();
          }}
        >
          Remove from group
        </button>
      </span>
    ) : null;

  return (
    <div
      className={classes.join(' ')}
      data-board-node={node.id}
      style={style}
      onKeyDown={handleRootKeyDown}
    >
      <Handle type="target" position={Position.Left} className="board-handle" />
      <Handle type="source" position={Position.Right} className="board-handle" />
      {selfFocusing ? (
        <div
          className={cardClasses.join(' ')}
          onPointerDown={handlePointerDown}
          onPointerUp={handlePointerUp}
          onDoubleClick={handleDoubleClick}
        >
          {children}
          {membershipRow}
          {confirmRow}
        </div>
      ) : (
        <div
          role="button"
          tabIndex={0}
          aria-label={label}
          className={cardClasses.join(' ')}
          onKeyDown={handleKeyDown}
          onPointerDown={handlePointerDown}
          onPointerUp={handlePointerUp}
          onDoubleClick={handleDoubleClick}
        >
          {children}
          {membershipRow}
          {confirmRow}
        </div>
      )}
      {confirming ? null : (
        <button
          ref={triggerRef}
          type="button"
          className="board-node__remove nodrag nopan"
          aria-label={`Remove ${BOARD_NODE_LABELS[variant]} ${title}`}
          onClick={(event) => {
            event.stopPropagation();
            setConfirming(true);
          }}
        >
          ×
        </button>
      )}
    </div>
  );
}
