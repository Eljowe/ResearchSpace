/**
 * Adding nodes from the board toolbar (TASKS M4-02).
 *
 * Every kind is placed at the centre of the current viewport. A paper or note
 * is chosen from the library in a second panel of the Add popover; one that
 * already has a node is not duplicated, because `planAddNode` reports `focus`
 * and the canvas centres the existing node instead.
 */

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { PlusIcon } from '../../components/Icons';
import type { BoardNode, BoardNodeKind, BoardViewport, Note, Source } from '../../lib/db/types';
import type { BoardCanvasSize, BoardCandidate, BoardCandidateRow } from './boardModel';
import {
  filterBoardCandidates,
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
  /** `refId` picks a library row; without it the newest one is used. */
  add(kind: BoardNodeKind, refId?: string): void;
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
    (kind: BoardNodeKind, refId?: string): void => {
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
        const source =
          refId === undefined ? newestSource(sources) : sources.find((item) => item.id === refId);
        if (source === undefined) return;
        input.refId = source.id;
        input.title = source.title;
      } else if (kind === 'note') {
        const note =
          refId === undefined ? newestNote(notes) : notes.find((item) => item.id === refId);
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
  onAdd(kind: BoardNodeKind, refId?: string): void;
}

/** First author plus `et al.` and the year, as the picker's quiet meta line. */
function candidateMeta(row: BoardCandidateRow): string {
  if (row.kind !== 'paper') return '';
  const first = row.authors[0]?.trim() ?? '';
  const author = first.length === 0 ? '' : row.authors.length > 1 ? `${first} et al.` : first;
  return [author, row.year === null ? '' : String(row.year)]
    .filter((part) => part.length > 0)
    .join(' · ');
}

/** The tallest the Add popover grows before its own scrollport takes over. */
const MENU_MAX_HEIGHT = 320;
/** Even on a short window the scrollport keeps room for a couple of rows. */
const MENU_MIN_HEIGHT = 140;
/** Gap between the popover and the window edge, and between it and its trigger. */
const MENU_EDGE_GAP = 8;
const MENU_TRIGGER_GAP = 6;

interface MenuPlacement {
  above: boolean;
  maxHeight: number;
}

/** The header's "Add" popover: kind buttons, then a library picker for paper and note. */
export function AddNodeMenu({ nodes, sources, notes, canAdd, onAdd }: AddNodeMenuProps) {
  const [open, setOpen] = useState(false);
  const [picking, setPicking] = useState<'paper' | 'note' | null>(null);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [placement, setPlacement] = useState<MenuPlacement | null>(null);
  const baseId = useId();
  const listId = `board-add-list-${baseId}`;
  const searchId = `board-add-search-${baseId}`;

  const closeMenu = useCallback((): void => {
    setOpen(false);
    setPicking(null);
    setQuery('');
    setActiveIndex(0);
  }, []);

  useEffect(() => {
    if (!open) return;

    const handlePointerDown = (event: PointerEvent): void => {
      if (rootRef.current !== null && event.target instanceof Node) {
        if (!rootRef.current.contains(event.target)) closeMenu();
      }
    };
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      closeMenu();
      triggerRef.current?.focus();
    };

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, closeMenu]);

  useEffect(() => {
    if (picking !== null) searchRef.current?.focus();
  }, [picking]);

  /*
   * The popover opens inside the window at every supported height. The kind
   * menu and the library picker differ in height, so each open measures the
   * trigger's room below and above, flips above only when that side is roomier,
   * and tightens the scrollport to the space that is actually there. The CSS
   * max-height is the fallback for the first frame.
   */
  useLayoutEffect(() => {
    if (!open) {
      setPlacement(null);
      return undefined;
    }

    const place = (): void => {
      const trigger = triggerRef.current;
      const menu = menuRef.current;
      if (trigger === null || menu === null) return;

      const rect = trigger.getBoundingClientRect();
      const roomBelow = window.innerHeight - rect.bottom - MENU_TRIGGER_GAP - MENU_EDGE_GAP;
      const roomAbove = rect.top - MENU_TRIGGER_GAP - MENU_EDGE_GAP;
      const wanted = Math.min(Math.max(menu.scrollHeight, MENU_MIN_HEIGHT), MENU_MAX_HEIGHT);
      const above = roomBelow < wanted && roomAbove > roomBelow;
      const maxHeight = Math.min(
        MENU_MAX_HEIGHT,
        Math.max(MENU_MIN_HEIGHT, above ? roomAbove : roomBelow),
      );

      setPlacement((current) =>
        current !== null && current.above === above && current.maxHeight === maxHeight
          ? current
          : { above, maxHeight },
      );
    };

    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [open, picking]);

  const candidates = useMemo((): BoardCandidate[] => {
    if (picking === 'paper') {
      return sources.map((source) => ({
        id: source.id,
        kind: 'paper',
        title: source.title,
        authors: source.authors,
        year: source.year,
      }));
    }
    if (picking === 'note') {
      return notes.map((note) => ({
        id: note.id,
        kind: 'note',
        title: note.title,
        authors: [],
        year: null,
      }));
    }
    return [];
  }, [picking, sources, notes]);

  const rows = useMemo(
    () => filterBoardCandidates(candidates, query, nodes),
    [candidates, query, nodes],
  );

  const active = rows.length === 0 ? -1 : Math.min(activeIndex, rows.length - 1);
  const activeOptionId = active >= 0 ? `${listId}-option-${active}` : undefined;

  useEffect(() => {
    if (picking === null || active < 0) return;
    const option = listRef.current?.children[active];
    if (option instanceof HTMLElement) option.scrollIntoView({ block: 'nearest' });
  }, [active, picking]);

  const chooseKind = (kind: BoardNodeKind): void => {
    if (!canAdd(kind)) return;
    if (kind === 'paper' || kind === 'note') {
      setPicking(kind);
      setQuery('');
      setActiveIndex(0);
      return;
    }
    closeMenu();
    onAdd(kind);
    // The menu unmounts with the choice; the trigger outlives it, so focus
    // returns there instead of falling to <body> (as it does after a row pick).
    triggerRef.current?.focus();
  };

  const chooseRow = (row: BoardCandidateRow): void => {
    if (picking === null) return;
    const kind = picking;
    closeMenu();
    onAdd(kind, row.id);
    triggerRef.current?.focus();
  };

  const move = (delta: number): void => {
    if (rows.length === 0) return;
    setActiveIndex((current) => {
      const base = current < 0 ? 0 : current;
      return (base + delta + rows.length) % rows.length;
    });
  };

  const handleSearchKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      move(1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      move(-1);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      const row = rows[active];
      if (row !== undefined) chooseRow(row);
    }
  };

  const clearSearch = (): void => {
    setQuery('');
    setActiveIndex(0);
    searchRef.current?.focus();
  };

  const isPaperPicker = picking === 'paper';

  return (
    <div className="board-add" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className="btn"
        aria-expanded={open}
        aria-haspopup="true"
        onClick={() => {
          if (open) {
            closeMenu();
          } else {
            setOpen(true);
            setPicking(null);
            setQuery('');
            setActiveIndex(0);
          }
        }}
      >
        <PlusIcon size={14} />
        Add
      </button>
      {open ? (
        picking === null ? (
          <div
            ref={menuRef}
            className={`board-add__menu${placement?.above === true ? ' board-add__menu--above' : ''}`}
            style={placement === null ? undefined : { maxHeight: placement.maxHeight }}
            role="group"
            aria-label="Add a card"
          >
            {BOARD_ADD_KINDS.map((kind) => (
              <button
                key={kind}
                type="button"
                className="board-add__item"
                disabled={!canAdd(kind)}
                onClick={() => chooseKind(kind)}
              >
                <span className="board-add__name">{addLabel(kind)}</span>
                <span className="board-add__hint">{addHint(kind, nodes, sources, notes)}</span>
              </button>
            ))}
          </div>
        ) : (
          <div
            ref={menuRef}
            className={`board-add__menu board-add__menu--picker${
              placement?.above === true ? ' board-add__menu--above' : ''
            }`}
            style={placement === null ? undefined : { maxHeight: placement.maxHeight }}
            role="group"
            aria-label={`Add a ${isPaperPicker ? 'paper' : 'note'}`}
          >
            <p className="board-add__picker-title">{`Add a ${isPaperPicker ? 'paper' : 'note'}`}</p>

            <label className="sr-only" htmlFor={searchId}>
              {isPaperPicker ? 'Search papers' : 'Search notes'}
            </label>
            <input
              id={searchId}
              ref={searchRef}
              className="board-add__search"
              type="search"
              role="combobox"
              aria-expanded={true}
              aria-controls={listId}
              aria-autocomplete="list"
              aria-activedescendant={activeOptionId}
              placeholder={
                isPaperPicker ? 'Search title, first author or year' : 'Search note titles'
              }
              autoComplete="off"
              spellCheck={false}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setActiveIndex(0);
              }}
              onKeyDown={handleSearchKeyDown}
            />

            <div
              ref={listRef}
              id={listId}
              className="board-add__list"
              role="listbox"
              aria-label={isPaperPicker ? 'Library papers' : 'Library notes'}
            >
              {rows.map((row, index) => {
                const meta = candidateMeta(row);
                return (
                  <button
                    key={row.id}
                    id={`${listId}-option-${index}`}
                    type="button"
                    role="option"
                    aria-selected={index === active}
                    className={
                      index === active ? 'board-add__row board-add__row--active' : 'board-add__row'
                    }
                    tabIndex={-1}
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseEnter={() => setActiveIndex(index)}
                    onClick={() => chooseRow(row)}
                  >
                    <span className="board-add__row-title">
                      {row.title.length > 0
                        ? row.title
                        : row.kind === 'note'
                          ? 'Untitled note'
                          : 'Untitled paper'}
                    </span>
                    {meta.length > 0 || row.onBoard ? (
                      <span className="board-add__row-meta">
                        {meta.length > 0 ? <span>{meta}</span> : null}
                        {row.onBoard ? <span className="board-add__onboard">On board</span> : null}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>

            {rows.length === 0 ? (
              <div className="board-add__empty">
                {candidates.length === 0 ? (
                  <p>
                    {isPaperPicker
                      ? 'No papers yet. Import one from the Library.'
                      : 'No notes yet. Write one in Notes.'}
                  </p>
                ) : (
                  <>
                    <p>
                      No {isPaperPicker ? 'papers' : 'notes'} match “{query.trim()}”.
                    </p>
                    <button type="button" className="board-add__clear" onClick={clearSearch}>
                      Clear search
                    </button>
                  </>
                )}
              </div>
            ) : null}
          </div>
        )
      ) : null}
    </div>
  );
}
