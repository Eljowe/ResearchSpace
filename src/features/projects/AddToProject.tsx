/**
 * Add-to-project affordances (TASKS M7-05).
 *
 * A paper can join several projects; adding it to the one it already belongs to
 * is a no-op reported as "Already in project", never a duplicate membership.
 * The same menu backs the inspector, a library row and the empty-state picker.
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { repository } from '../../db/memory';
import { describeError } from '../../lib/errors';
import type { Source } from '../../lib/db/types';
import { isTauriRuntime } from '../../services/ipc';
import { addProjectSource, listProjectSources } from '../../services/projects';
import { listSources } from '../../services/sources';
import { sourceFromRow } from '../export/exportModel';
import { NewProjectForm, visibleProjects } from './ProjectSwitcher';
import { useCloseOnDialogOpen } from '../library/modalStack';
import { refreshProjects, useProjects } from './projectStore';

function errorText(caught: unknown): string {
  return describeError(caught);
}

/** A long project name truncates instead of widening the menu past this width. */
const MENU_MIN_WIDTH = 220;
const MENU_MAX_WIDTH = 'min(320px, calc(100vw - 32px))';
const MENU_MAX_HEIGHT = 420;
/** Even on a short viewport the scrollport keeps room for a few rows. */
const MENU_MIN_HEIGHT = 160;
/** Gap between the panel and the viewport edge on every side. */
const MENU_EDGE_GAP = 8;
/** Gap between the panel and the trigger. */
const MENU_TRIGGER_GAP = 8;
/** Below the dialog layer (50-60), above the selection toolbar (40). */
const MENU_Z_INDEX = 45;

interface MenuPosition {
  top: number;
  left: number;
  maxHeight: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

interface VisibleBounds {
  top: number;
  bottom: number;
}

/**
 * The viewport clipped by every ancestor that hides or scrolls its overflow.
 * `.table-wrap` (hidden) and `.library-inspector` (auto) both cut the trigger
 * when a scroll moves it out of sight, which closes the panel.
 */
function visibleBounds(element: HTMLElement): VisibleBounds {
  let top = 0;
  let bottom = window.innerHeight;
  let node = element.parentElement;
  while (node !== null) {
    const style = window.getComputedStyle(node);
    if (style.overflowX !== 'visible' || style.overflowY !== 'visible') {
      const rect = node.getBoundingClientRect();
      top = Math.max(top, rect.top);
      bottom = Math.min(bottom, rect.bottom);
    }
    node = node.parentElement;
  }
  return { top, bottom };
}

/** A detached, hidden, or scrolled-away trigger takes its panel with it. */
function triggerInView(trigger: HTMLElement): boolean {
  if (!trigger.isConnected) return false;
  const rect = trigger.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return false;
  const bounds = visibleBounds(trigger);
  return rect.bottom > bounds.top && rect.top < bounds.bottom;
}

export interface AddToProjectButtonProps {
  sourceId: string;
  /** Accessible label for the trigger, usually naming the paper. */
  label?: string;
  /** Tooltip for the trigger, such as "Add <title> to a project". */
  title?: string;
  /**
   * Visible trigger text. A project-scoped library says "Add to another
   * project" because the row is already inside the active project.
   */
  triggerText?: string;
  /** The inspector shows "In 2 projects"; rows stay compact. */
  showCount?: boolean;
  compact?: boolean;
  /**
   * Menu side: `'end'` anchors the panel's right edge to the trigger, so a
   * trigger at the right of its box opens the panel inward instead of clipping.
   */
  align?: 'start' | 'end';
  /**
   * Tab order for the trigger. A library row passes -1 unless its row holds the
   * roving tab stop, so a row costs one stop instead of one per control.
   */
  tabIndex?: number;
  onAdded?: () => void;
}

export function AddToProjectButton({
  sourceId,
  label,
  title,
  triggerText = 'Add to project',
  showCount = false,
  compact = false,
  align = 'start',
  tabIndex,
  onAdded,
}: AddToProjectButtonProps) {
  const state = useProjects();
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [returnFocus, setReturnFocus] = useState(false);
  const [projectCount, setProjectCount] = useState<number | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [menuPosition, setMenuPosition] = useState<MenuPosition | null>(null);
  const options = visibleProjects(state);

  const close = useCallback((): void => {
    setOpen(false);
    setCreating(false);
  }, []);

  // A dialog opening above the menu (a drag-and-drop import) closes it rather
  // than leaving it floating over the backdrop.
  useCloseOnDialogOpen(open, close);

  useEffect(() => {
    if (!showCount) return undefined;
    let cancelled = false;

    void Promise.all(
      state.projects.map(async (project) => {
        const members = await listProjectSources(project.id);
        return members.includes(sourceId);
      }),
    )
      .then((flags) => {
        if (!cancelled) setProjectCount(flags.filter(Boolean).length);
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
    };
  }, [showCount, sourceId, state.projects]);

  useEffect(() => {
    if (!open) return undefined;
    const handlePointerDown = (event: PointerEvent): void => {
      if (!(event.target instanceof Node)) return;
      const root = rootRef.current;
      const panel = panelRef.current;
      if (root?.contains(event.target) === true) return;
      if (panel?.contains(event.target) === true) return;
      setOpen(false);
      setCreating(false);
    };
    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setOpen(false);
      setCreating(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [open]);

  /** Opening moves focus into the menu, so the tab order and Escape work. */
  useEffect(() => {
    if (!open) return;
    const panel = panelRef.current;
    if (panel === null) return;
    const first = panel.querySelector<HTMLElement>('[role="menuitem"]');
    first?.focus();
  }, [open]);

  // A chosen project closes the menu and unmounts the focused item. Focus goes
  // back to the trigger once `busy` clears, because a disabled button cannot
  // take focus while the save is still in flight.
  useEffect(() => {
    if (!returnFocus || busy) return;
    setReturnFocus(false);
    triggerRef.current?.focus();
  }, [returnFocus, busy]);

  /*
   * The panel is portalled to `document.body`, so no ancestor can clip it. It is
   * measured once per open (and on resize or any scroll) against the trigger's
   * viewport rect, then pinned with fixed coordinates. The first render is
   * hidden at the origin until the layout effect has the measurement, so the
   * stale-position frame is never painted and no render measures the DOM.
   */
  useLayoutEffect(() => {
    if (!open) {
      setMenuPosition(null);
      return undefined;
    }

    const place = (): void => {
      const trigger = triggerRef.current;
      const panel = panelRef.current;
      if (trigger === null || panel === null) return;
      if (!triggerInView(trigger)) {
        setOpen(false);
        setCreating(false);
        return;
      }

      const rect = trigger.getBoundingClientRect();
      const panelRect = panel.getBoundingClientRect();
      const panelWidth =
        panelRect.width > 0 ? panelRect.width : Math.min(320, window.innerWidth - 32);
      const measuredHeight = panelRect.height > 0 ? panelRect.height : MENU_MAX_HEIGHT;
      const roomBelow = window.innerHeight - rect.bottom;
      const roomAbove = rect.top;
      // Flip above only when the panel does not fit below and above is roomier.
      const above =
        rect.bottom + MENU_TRIGGER_GAP + measuredHeight > window.innerHeight - MENU_EDGE_GAP &&
        roomAbove > roomBelow;
      const maxHeight = clamp(
        (above ? roomAbove : roomBelow) - 2 * MENU_EDGE_GAP,
        MENU_MIN_HEIGHT,
        MENU_MAX_HEIGHT,
      );
      const height = Math.min(measuredHeight, maxHeight);
      const rawLeft = align === 'end' ? rect.right - panelWidth : rect.left;
      const left = clamp(rawLeft, MENU_EDGE_GAP, window.innerWidth - panelWidth - MENU_EDGE_GAP);
      const rawTop = above
        ? Math.max(MENU_EDGE_GAP, rect.top - MENU_TRIGGER_GAP - height)
        : rect.bottom + MENU_TRIGGER_GAP;
      const top = clamp(rawTop, MENU_EDGE_GAP, window.innerHeight - height - MENU_EDGE_GAP);

      setMenuPosition((current) =>
        current !== null &&
        current.top === top &&
        current.left === left &&
        current.maxHeight === maxHeight
          ? current
          : { top, left, maxHeight },
      );
    };

    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, align, creating, options.length]);

  /**
   * The menu's own item list, in DOM order: project rows plus "New project…".
   * Escape stays on the document listener below so it also works from the
   * inline create form; arrows and Home/End only move between menu items.
   */
  const moveFocus = (direction: 1 | -1 | 'first' | 'last'): void => {
    const panel = panelRef.current;
    if (panel === null) return;
    const items = Array.from(panel.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    if (items.length === 0) return;

    const currentIndex = items.findIndex((item) => item === document.activeElement);
    let nextIndex = 0;
    if (direction === 'first') nextIndex = 0;
    else if (direction === 'last') nextIndex = items.length - 1;
    else if (currentIndex === -1) nextIndex = direction === 1 ? 0 : items.length - 1;
    else nextIndex = (currentIndex + direction + items.length) % items.length;
    items[nextIndex]?.focus();
  };

  const handleMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    // The inline create form owns its own keys, including its inputs' arrows.
    if (
      event.target instanceof HTMLElement &&
      event.target.closest('input, textarea, select, form') !== null
    ) {
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      moveFocus(1);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      moveFocus(-1);
      return;
    }
    if (event.key === 'Home') {
      event.preventDefault();
      moveFocus('first');
      return;
    }
    if (event.key === 'End') {
      event.preventDefault();
      moveFocus('last');
    }
  };

  const add = (projectId: string, projectName: string): void => {
    if (busy) return;
    setBusy(true);
    setFeedback(null);

    void addProjectSource(projectId, sourceId)
      .then(async (membership) => {
        setFeedback(membership.added ? `Added to ${projectName}.` : 'Already in project.');
        setOpen(false);
        setCreating(false);
        setReturnFocus(true);
        await refreshProjects();
        onAdded?.();
      })
      .catch((caught: unknown) => {
        setFeedback(errorText(caught));
      })
      .finally(() => {
        setBusy(false);
      });
  };

  return (
    <div ref={rootRef} style={{ position: 'relative', display: 'inline-flex', gap: 6 }}>
      <button
        ref={triggerRef}
        type="button"
        className="btn btn--sm"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label ?? triggerText}
        title={title}
        tabIndex={tabIndex}
        style={compact ? { paddingInline: 8 } : undefined}
        disabled={busy}
        onClick={() => {
          setOpen((current) => !current);
          setFeedback(null);
        }}
      >
        {triggerText}
      </button>

      {showCount && projectCount !== null && projectCount > 0 ? (
        <span className="field__hint" style={{ margin: 0, alignSelf: 'center' }}>
          In {projectCount} {projectCount === 1 ? 'project' : 'projects'}
        </span>
      ) : null}

      {open
        ? createPortal(
            <div
              ref={panelRef}
              role="menu"
              aria-label="Add to project"
              onKeyDown={handleMenuKeyDown}
              style={{
                position: 'fixed',
                top: menuPosition?.top ?? 0,
                left: menuPosition?.left ?? 0,
                visibility: menuPosition === null ? 'hidden' : 'visible',
                zIndex: MENU_Z_INDEX,
                display: 'grid',
                gap: 2,
                width: 'max-content',
                minWidth: MENU_MIN_WIDTH,
                maxWidth: MENU_MAX_WIDTH,
                maxHeight: menuPosition?.maxHeight ?? MENU_MAX_HEIGHT,
                overflowY: 'auto',
                padding: 6,
                border: '1px solid var(--line-strong)',
                borderRadius: 'var(--radius-md)',
                background: 'var(--panel)',
                boxShadow: 'var(--shadow-card)',
              }}
            >
              {options.length === 0 ? (
                <p className="field__hint" style={{ margin: 0, padding: '2px 4px' }}>
                  No projects yet.
                </p>
              ) : (
                options.map((project) => (
                  <button
                    key={project.id}
                    type="button"
                    role="menuitem"
                    className="chip"
                    style={{ justifyContent: 'space-between', minWidth: 0 }}
                    disabled={busy}
                    onClick={() => add(project.id, project.name)}
                  >
                    <span
                      title={project.name}
                      style={{
                        flex: '1 1 auto',
                        minWidth: 0,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {project.name}
                    </span>
                    <span className="field__hint" style={{ margin: 0, flex: '0 0 auto' }}>
                      {project.sourceCount}
                    </span>
                  </button>
                ))
              )}

              {creating ? (
                <div style={{ padding: 4 }}>
                  <NewProjectForm compact onCancel={() => setCreating(false)} />
                </div>
              ) : (
                <button
                  type="button"
                  role="menuitem"
                  className="chip"
                  style={{ justifyContent: 'flex-start' }}
                  onClick={() => setCreating(true)}
                >
                  New project…
                </button>
              )}
            </div>,
            document.body,
          )
        : null}

      {feedback === null ? null : (
        <span
          role="status"
          className="field__hint"
          style={{ margin: 0, alignSelf: 'center', color: 'var(--muted)' }}
        >
          {feedback}
        </span>
      )}
    </div>
  );
}

export interface AddFromLibraryProps {
  projectId: string;
  projectName: string;
  onAdded?: () => void;
}

type LibraryLoadState = 'loading' | 'ready' | 'failed';

/** The empty state's "Add from library" picker over every paper. */
export function AddFromLibrary({ projectId, projectName, onAdded }: AddFromLibraryProps) {
  const isDesktop = isTauriRuntime();
  const [open, setOpen] = useState(false);
  const [sourceId, setSourceId] = useState('');
  const [feedback, setFeedback] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // The browser has no persistence beyond the seeded repository, so it keeps
  // the synchronous list. The desktop app has to ask `sources_list`; otherwise
  // this picker offers the demo seed and cannot file a real paper.
  const [sources, setSources] = useState<Source[]>(() =>
    isDesktop ? [] : repository.listSources(),
  );
  const [loadState, setLoadState] = useState<LibraryLoadState>(isDesktop ? 'loading' : 'ready');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadToken, setLoadToken] = useState(0);

  useEffect(() => {
    if (!isDesktop) return undefined;

    let cancelled = false;
    setLoadState('loading');
    setLoadError(null);

    listSources()
      .then((rows) => {
        if (cancelled) return;
        setSources(rows.map(sourceFromRow));
        setLoadState('ready');
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        setSources([]);
        setLoadState('failed');
        setLoadError(errorText(caught));
      });

    return () => {
      cancelled = true;
    };
  }, [isDesktop, loadToken]);

  const add = (): void => {
    if (sourceId.length === 0 || busy) return;
    setBusy(true);
    setFeedback(null);

    void addProjectSource(projectId, sourceId)
      .then(async (membership) => {
        setFeedback(membership.added ? `Added to ${projectName}.` : 'Already in project.');
        setSourceId('');
        await refreshProjects();
        onAdded?.();
      })
      .catch((caught: unknown) => {
        setFeedback(errorText(caught));
      })
      .finally(() => {
        setBusy(false);
      });
  };

  if (!open) {
    return (
      <button type="button" className="btn btn--sm" onClick={() => setOpen(true)}>
        Add from library
      </button>
    );
  }

  return (
    <div className="card" style={{ padding: 10, display: 'grid', gap: 8, textAlign: 'left' }}>
      <label className="field__label" htmlFor="add-from-library-source">
        Add a paper to {projectName}
      </label>
      <div className="form-row" style={{ gap: 6 }}>
        <select
          id="add-from-library-source"
          className="input"
          value={sourceId}
          onChange={(event) => setSourceId(event.target.value)}
          disabled={busy || loadState !== 'ready' || sources.length === 0}
        >
          <option value="">Choose a paper…</option>
          {sources.map((source: Source) => (
            <option key={source.id} value={source.id}>
              {source.title}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="btn btn--sm"
          disabled={busy || sourceId.length === 0}
          onClick={add}
        >
          Add
        </button>
        <button type="button" className="btn btn--sm" onClick={() => setOpen(false)}>
          Close
        </button>
      </div>
      {loadState === 'loading' ? (
        <p className="field__hint" role="status" style={{ margin: 0 }}>
          Loading papers…
        </p>
      ) : null}
      {loadState === 'failed' ? (
        <div className="library-notice" role="alert">
          <p>Papers failed to load ({loadError ?? 'unknown error'}).</p>
          <button
            type="button"
            className="btn btn--sm"
            onClick={() => setLoadToken((token) => token + 1)}
          >
            Retry
          </button>
        </div>
      ) : null}
      {loadState === 'ready' && sources.length === 0 ? (
        <p className="field__hint" style={{ margin: 0 }}>
          No papers yet. Import one in the Library.
        </p>
      ) : null}
      {feedback === null ? null : (
        <p className="field__hint" role="status" style={{ margin: 0 }}>
          {feedback}
        </p>
      )}
    </div>
  );
}
