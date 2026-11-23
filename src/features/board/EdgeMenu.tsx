/**
 * The relation menu anchored on an edge label (TASKS M4-03).
 *
 * The label is edited locally and committed on blur or Enter; Escape reverts
 * and hands focus back to the label button through `onClosed`.
 */

import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { BoardEdge, BoardEdgeKind } from '../../lib/db/types';
import { BOARD_EDGE_KINDS, BOARD_EDGE_LABELS } from './boardModel';
import { useBoardActions } from './boardUi';

export interface EdgeMenuProps {
  edge: BoardEdge;
  /** Escape or delete: the label button takes focus back. */
  onClosed(): void;
}

/** Gap between the menu and its label, and between it and the canvas edge. */
const MENU_GAP = 6;
const MENU_EDGE_GAP = 8;

export function EdgeMenu({ edge, onClosed }: EdgeMenuProps) {
  const actions = useBoardActions();
  const [label, setLabel] = useState(edge.label ?? '');
  const inputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [above, setAbove] = useState(false);

  /*
   * The label sits inside the canvas and the canvas clips its overflow, so a
   * menu opened under a low label is cut off. Measure both sides of the label
   * against the canvas and open upward when that side has more room. The menu
   * is inside the zoomed viewport, so its layout height is scaled into screen
   * pixels before the comparison.
   */
  useLayoutEffect(() => {
    const menu = menuRef.current;
    const anchor = menu?.parentElement;
    const labelButton = anchor?.querySelector<HTMLElement>('.board-edge__label') ?? null;
    if (menu === null || labelButton === null) return;

    const canvas = menu.closest('.board__canvas');
    const bounds = (canvas ?? document.body).getBoundingClientRect();
    const labelRect = labelButton.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const scale = menu.offsetHeight > 0 ? menuRect.height / menu.offsetHeight : 1;
    const wanted = menu.scrollHeight * scale + MENU_GAP + MENU_EDGE_GAP;

    const roomBelow = bounds.bottom - labelRect.bottom;
    const roomAbove = labelRect.top - bounds.top;
    setAbove(roomBelow < wanted && roomAbove > roomBelow);
  }, [edge.id]);

  useEffect(() => {
    const input = inputRef.current;
    if (input === null) return;
    input.focus();
    input.select();
  }, [edge.id]);

  useEffect(() => {
    setLabel(edge.label ?? '');
  }, [edge.id, edge.label]);

  const commit = (): void => {
    const next = label.trim();
    if (next === (edge.label ?? '').trim()) return;
    actions.setEdgeLabel(edge.id, next);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter') {
      event.preventDefault();
      commit();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setLabel(edge.label ?? '');
      onClosed();
    }
  };

  const chooseKind = (kind: BoardEdgeKind): void => {
    if (kind !== edge.kind) actions.setEdgeKind(edge.id, kind);
  };

  return (
    <div
      ref={menuRef}
      className={`board-edge__menu nodrag nopan${above ? ' board-edge__menu--above' : ''}`}
      role="group"
      aria-label="Relation"
      onPointerDown={(event) => event.stopPropagation()}
    >
      <label className="board-edge__field">
        <span className="board-edge__field-label">Label</span>
        <input
          ref={inputRef}
          className="board-edge__input"
          type="text"
          value={label}
          placeholder={BOARD_EDGE_LABELS[edge.kind]}
          onChange={(event) => setLabel(event.target.value)}
          onBlur={commit}
          onKeyDown={handleKeyDown}
        />
      </label>
      <div className="board-edge__kinds" role="group" aria-label="Relation kind">
        {BOARD_EDGE_KINDS.map((kind) => (
          <button
            key={kind}
            type="button"
            className="board-edge__kind"
            aria-pressed={edge.kind === kind}
            onClick={() => chooseKind(kind)}
          >
            {BOARD_EDGE_LABELS[kind]}
          </button>
        ))}
      </div>
      <button
        type="button"
        className="board-edge__delete"
        onClick={() => {
          actions.removeEdge(edge.id);
          onClosed();
        }}
      >
        Delete relation
      </button>
    </div>
  );
}
