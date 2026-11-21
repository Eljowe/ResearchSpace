/**
 * Adding nodes from the board toolbar (TASKS M4-02).
 *
 * Every kind is placed at the centre of the current viewport. A paper or note
 * that already has a node is not duplicated: `planAddNode` reports `focus` and
 * the canvas centres the existing node instead.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PlusIcon } from '../../components/Icons';
import type { BoardNode, BoardNodeKind, BoardViewport, Note, Source } from '../../lib/db/types';
import type { BoardCanvasSize } from './boardModel';
import {
  findNodeByRef,
  groupZ,
  planAddNode,
  viewportCenterPosition,
  type NewBoardNode,
} from './boardModel';
import { BOARD_NODE_LABELS } from './boardModel';
import { DEFAULT_GROUP_SIZE, NODE_SIZES, newBoardId } from './boardUi';

export interface BoardAddInputs {
  nodes: readonly BoardNode[];
  sources: readonly Source[];
  notes: readonly Note[];
  viewport: BoardViewport;
  canvas: BoardCanvasSize;
  /** Active project stamped on new nodes; null/absent leaves them unfiled. */
  projectId?: string | null;
  addNode(node: BoardNode): void;
  /** Centre an existing node after a deduplicated add. */
  focusNode(node: BoardNode): void;
}

export interface BoardAdd {
  add(kind: BoardNodeKind): void;
  /** A paper or note can only be added while the library has one. */
  canAdd(kind: BoardNodeKind): boolean;
}

function newestSource(sources: readonly Source[]): Source | undefined {
  return sources.length === 0 ? undefined : sources[sources.length - 1];
}

function newestNote(notes: readonly Note[]): Note | undefined {
  return notes.length === 0 ? undefined : notes[notes.length - 1];
}

export function useBoardAdd(inputs: BoardAddInputs): BoardAdd {
  const { nodes, sources, notes, viewport, canvas, projectId, addNode, focusNode } = inputs;

  const canAdd = useCallback(
    (kind: BoardNodeKind): boolean => {
      if (kind === 'paper') return sources.length > 0;
      if (kind === 'note') return notes.length > 0;
      return true;
    },
    [sources, notes],
  );

  const add = useCallback(
    (kind: BoardNodeKind): void => {
      if (!canAdd(kind)) return;

      const position = viewportCenterPosition(viewport, canvas, NODE_SIZES[kind]);
      const id = newBoardId(kind);
      const input: NewBoardNode = {
        id,
        kind,
        x: position.x,
        y: position.y,
        ...(projectId === null || projectId === undefined ? {} : { projectId }),
      };

      if (kind === 'paper') {
        const source = newestSource(sources);
        if (source === undefined) return;
        input.refId = source.id;
        input.title = source.title;
      } else if (kind === 'note') {
        const note = newestNote(notes);
        if (note === undefined) return;
        input.refId = note.id;
        input.title = note.title;
      } else if (kind === 'text') {
        input.body = '';
      } else {
        input.z = groupZ(nodes);
        input.w = DEFAULT_GROUP_SIZE.width;
        input.h = DEFAULT_GROUP_SIZE.height;
        input.title = 'Group';
      }

      const plan = planAddNode(nodes, input);
      if (plan.action === 'focus') {
        focusNode(plan.node);
        return;
      }
      addNode(plan.node);
    },
    [addNode, canAdd, canvas, focusNode, nodes, notes, projectId, sources, viewport],
  );

  return useMemo(() => ({ add, canAdd }), [add, canAdd]);
}

/** Kinds in menu order; the label doubles as the button text. */
export const BOARD_ADD_KINDS: readonly BoardNodeKind[] = ['paper', 'note', 'text', 'group'];

export function addLabel(kind: BoardNodeKind): string {
  return BOARD_NODE_LABELS[kind];
}

/** A paper or note already on the board would focus rather than duplicate. */
export function addHint(
  kind: BoardNodeKind,
  nodes: readonly BoardNode[],
  sources: readonly Source[],
  notes: readonly Note[],
): string {
  if (kind === 'paper') {
    const source = newestSource(sources);
    if (source === undefined) return 'No paper in the library';
    return findNodeByRef(nodes, 'paper', source.id) !== undefined
      ? 'Already on the board'
      : source.title;
  }
  if (kind === 'note') {
    const note = newestNote(notes);
    if (note === undefined) return 'No note yet';
    return findNodeByRef(nodes, 'note', note.id) !== undefined
      ? 'Already on the board'
      : note.title;
  }
  if (kind === 'group') return 'Frame for related cards';
  return 'Blank card you can type into';
}

export interface AddNodeMenuProps {
  nodes: readonly BoardNode[];
  sources: readonly Source[];
  notes: readonly Note[];
  canAdd(kind: BoardNodeKind): boolean;
  onAdd(kind: BoardNodeKind): void;
}

/** The header's "Add" popover: one button per node kind. */
export function AddNodeMenu({ nodes, sources, notes, canAdd, onAdd }: AddNodeMenuProps) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (event: PointerEvent): void => {
      if (rootRef.current !== null && event.target instanceof Node) {
        if (!rootRef.current.contains(event.target)) setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      triggerRef.current?.focus();
    };

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  return (
    <div className="board-add" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className="btn"
        aria-expanded={open}
        aria-haspopup="true"
        onClick={() => setOpen((current) => !current)}
      >
        <PlusIcon size={14} />
        Add
      </button>
      {open ? (
        <div className="board-add__menu" role="group" aria-label="Add a card">
          {BOARD_ADD_KINDS.map((kind) => (
            <button
              key={kind}
              type="button"
              className="board-add__item"
              disabled={!canAdd(kind)}
              onClick={() => {
                setOpen(false);
                onAdd(kind);
              }}
            >
              <span className="board-add__name">{addLabel(kind)}</span>
              <span className="board-add__hint">{addHint(kind, nodes, sources, notes)}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
