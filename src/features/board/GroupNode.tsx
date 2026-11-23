/**
 * A group frame: a resizable, collapsible region that carries its children.
 *
 * The frame is sized by the canvas (React Flow node style), so the card fills
 * it. Collapsing hides the children; resizing previews live and is committed
 * once on release (TASKS M4-04). A card dropped inside joins the group; the
 * `Add cards…` picker is the keyboard path to the same membership.
 */

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { NodeResizer, type NodeProps } from '@xyflow/react';
import type { BoardNodeBox } from './boardUi';
import { DEFAULT_GROUP_SIZE, nodeAriaLabel, useBoardActions, type BoardFlowNode } from './boardUi';
import { NodeCard, NodeRename } from './NodeCard';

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
  const { node, title, meta, hiddenCount, childCount, dropTarget, groupCandidates } = data;
  const box = groupBox(node);
  const collapsed = node.collapsed;
  const [renaming, setRenaming] = useState(false);
  const [picking, setPicking] = useState(false);
  const [query, setQuery] = useState('');
  const renameRef = useRef<HTMLButtonElement>(null);
  const addCardsRef = useRef<HTMLButtonElement>(null);
  const pickerRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const returnRenameFocus = useRef(false);
  const pickerId = `board-group-picker-${node.id}`;

  const closePicker = useCallback((): void => {
    setPicking(false);
    setQuery('');
    addCardsRef.current?.focus();
  }, []);

  useEffect(() => {
    if (picking) searchRef.current?.focus();
  }, [picking]);

  useEffect(() => {
    if (!picking) return;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      closePicker();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [picking, closePicker]);

  // The Rename trigger is unmounted while the field is open, so it returns in
  // the same commit that hides the field; the effect then hands focus back.
  useEffect(() => {
    if (renaming || !returnRenameFocus.current) return;
    returnRenameFocus.current = false;
    renameRef.current?.focus();
  }, [renaming]);

  const needle = query.trim().toLowerCase();
  const rows =
    needle.length === 0
      ? groupCandidates
      : groupCandidates.filter((candidate) => candidate.title.toLowerCase().includes(needle));

  const closeRename = (): void => {
    returnRenameFocus.current = true;
    setRenaming(false);
  };

  /**
   * The picker is a disclosure panel, so its own controls keep the keyboard:
   * Escape closes and returns to the trigger, arrows walk the search field,
   * the rows and Done, and Tab still reaches every one of them.
   */
  const handlePickerKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    event.stopPropagation();
    if (event.key === 'Escape') {
      event.preventDefault();
      closePicker();
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const controls = Array.from(
      pickerRef.current?.querySelectorAll<HTMLElement>('input, button') ?? [],
    );
    if (controls.length === 0) return;
    event.preventDefault();
    const current = controls.findIndex((control) => control === document.activeElement);
    const step = event.key === 'ArrowDown' ? 1 : -1;
    const next = current === -1 ? 0 : (current + step + controls.length) % controls.length;
    controls[next]?.focus();
  };

  return (
    <NodeCard
      node={node}
      variant="group"
      label={nodeAriaLabel('group', title)}
      title={title}
      dropTarget={dropTarget}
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
      {renaming ? (
        <NodeRename
          value={node.title ?? ''}
          placeholder="Group"
          label={`Rename ${title}`}
          onCommit={(next) => {
            closeRename();
            actions.setTitle(node.id, next);
          }}
          onCancel={closeRename}
        />
      ) : (
        <span className="board-node__title">{title}</span>
      )}
      <span className="board-node__meta">{collapsed ? `${hiddenCount} hidden` : meta}</span>
      {!collapsed && childCount === 0 ? (
        <span className="board-node__group-hint">Drop cards here, or use Add cards…</span>
      ) : null}
      <span className="board-node__foot">
        <button
          type="button"
          className="board-group__toggle nodrag nopan"
          aria-expanded={!collapsed}
          onClick={() => actions.setCollapsed(node.id, !collapsed)}
        >
          {collapsed ? 'Show contents' : 'Hide contents'}
        </button>
        {renaming ? null : (
          <button
            ref={renameRef}
            type="button"
            className="board-node__rename-trigger nodrag nopan"
            aria-label={`Rename ${title}`}
            onClick={(event) => {
              event.stopPropagation();
              setRenaming(true);
            }}
            onKeyDown={(event) => {
              event.stopPropagation();
            }}
          >
            Rename
          </button>
        )}
        <button
          ref={addCardsRef}
          type="button"
          className="board-node__add-cards nodrag nopan"
          aria-expanded={picking}
          aria-controls={picking ? pickerId : undefined}
          onClick={(event) => {
            event.stopPropagation();
            if (picking) closePicker();
            else setPicking(true);
          }}
          onKeyDown={(event) => event.stopPropagation()}
        >
          Add cards…
        </button>
        <span className="board-node__hint" aria-hidden="true">
          {box.w} × {box.h}
        </span>
      </span>

      {picking ? (
        <div
          ref={pickerRef}
          id={pickerId}
          className="board-group__picker nodrag nopan"
          role="group"
          aria-label={`Add cards to ${title}`}
          onPointerDown={(event) => event.stopPropagation()}
          onKeyDown={handlePickerKeyDown}
        >
          <label className="sr-only" htmlFor={`board-group-search-${node.id}`}>
            Search cards to add to {title}
          </label>
          <input
            id={`board-group-search-${node.id}`}
            ref={searchRef}
            type="search"
            className="board-group__search"
            placeholder="Search cards"
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <div className="board-group__rows">
            {rows.map((candidate) => (
              <div key={candidate.id} className="board-group__row">
                <span className="board-group__row-title">{candidate.title}</span>
                <button
                  type="button"
                  className="board-group__add"
                  aria-label={`Add ${candidate.title} to ${title}`}
                  onClick={() => {
                    actions.setParent(candidate.id, node.id);
                    setQuery('');
                    searchRef.current?.focus();
                  }}
                >
                  Add
                </button>
              </div>
            ))}
            {groupCandidates.length === 0 ? (
              <p className="board-group__empty">Every card is already in this group.</p>
            ) : rows.length === 0 ? (
              <p className="board-group__empty">No cards match “{query.trim()}”.</p>
            ) : null}
          </div>
          <div className="board-group__picker-foot">
            <button type="button" className="board-group__done" onClick={closePicker}>
              Done
            </button>
          </div>
        </div>
      ) : null}
    </NodeCard>
  );
}
