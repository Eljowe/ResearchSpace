/**
 * Project switchers (TASKS M7-04, UX section 3.1).
 *
 * One menu drives both controls: the rail `<select>` above Collections and the
 * global chip in the top bar. "All projects" is the default; archived projects
 * are hidden unless one is already active, in which case it stays visible and
 * dimmed. Every switch is announced in a live region and persisted through the
 * settings service by `projectStore`.
 */

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import { describeError } from '../../lib/errors';
import { PROJECT_NAME_MAX_LENGTH, type ProjectRecord } from '../../services/contracts';
import { createProject } from '../../services/projects';
import {
  activeProjectOf,
  refreshProjects,
  setActiveProject,
  useProjects,
  type ProjectsSnapshot,
} from './projectStore';

/** Projects the switchers show: live ones plus the active archived one. */
export function visibleProjects(state: ProjectsSnapshot): ProjectRecord[] {
  return state.projects.filter(
    (project) => project.archivedAt === null || project.id === state.activeId,
  );
}

function projectLabel(project: ProjectRecord): string {
  return project.archivedAt === null ? project.name : `${project.name} (archived)`;
}

/** "Project: Thesis, 34 papers" in a visually hidden polite region. */
export function projectAnnouncement(state: ProjectsSnapshot): string {
  const project = activeProjectOf(state);
  if (project === undefined) return 'Project: All projects';
  const papers = project.sourceCount === 1 ? '1 paper' : `${project.sourceCount} papers`;
  return `Project: ${project.name}, ${papers}`;
}

function errorText(caught: unknown): string {
  return describeError(caught);
}

export interface NewProjectFormProps {
  onCreated?: (project: ProjectRecord) => void;
  onCancel?: () => void;
  autoFocus?: boolean;
  compact?: boolean;
}

/** The small create affordance, with case-insensitive duplicate feedback. */
export function NewProjectForm({
  onCreated,
  onCancel,
  autoFocus = true,
  compact = false,
}: NewProjectFormProps) {
  const id = useId();
  const [name, setName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const trimmed = name.trim();
    if (trimmed.length === 0 || busy) return;

    setBusy(true);
    setError(null);
    void createProject(trimmed)
      .then(async (created) => {
        await refreshProjects();
        await setActiveProject(created.id);
        setName('');
        onCreated?.(created);
      })
      .catch((caught: unknown) => {
        setError(errorText(caught));
      })
      .finally(() => {
        setBusy(false);
      });
  };

  return (
    <form
      onSubmit={submit}
      style={{ display: 'grid', gap: compact ? 4 : 6 }}
      aria-label="New project"
    >
      <label className="field__label" htmlFor={`${id}-name`}>
        New project
      </label>
      <div className="form-row" style={{ gap: 6 }}>
        <input
          id={`${id}-name`}
          className="input"
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder="e.g. Thesis"
          maxLength={PROJECT_NAME_MAX_LENGTH}
          autoComplete="off"
          autoFocus={autoFocus}
          disabled={busy}
        />
        <button type="submit" className="btn btn--sm" disabled={busy || name.trim().length === 0}>
          Create
        </button>
        {onCancel === undefined ? null : (
          <button type="button" className="btn btn--sm" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
        )}
      </div>
      <p className="field__hint" style={{ margin: 0 }}>
        {name.length}/{PROJECT_NAME_MAX_LENGTH} characters
      </p>
      {error === null ? null : (
        <p className="field__hint" role="alert" style={{ margin: 0, color: 'var(--danger)' }}>
          {error}
        </p>
      )}
    </form>
  );
}

/** The rail-mounted native select, above Collections in the library sidebar. */
export function ProjectSelect() {
  const state = useProjects();
  const [creating, setCreating] = useState(false);
  const options = visibleProjects(state);

  return (
    <section aria-label="Project" style={{ display: 'grid', gap: 6 }}>
      <label className="field__label" htmlFor="library-project-select">
        Project
      </label>
      <select
        id="library-project-select"
        className="input"
        value={state.activeId ?? ''}
        onChange={(event) => {
          setCreating(false);
          void setActiveProject(event.target.value === '' ? null : event.target.value);
        }}
      >
        <option value="">All projects</option>
        {options.map((project) => (
          <option key={project.id} value={project.id}>
            {projectLabel(project)}
          </option>
        ))}
      </select>

      {state.notice === null ? null : (
        <p className="field__hint" role="status" style={{ margin: 0 }}>
          {state.notice}
        </p>
      )}

      {creating ? (
        <NewProjectForm
          compact
          onCreated={() => setCreating(false)}
          onCancel={() => setCreating(false)}
        />
      ) : (
        <button type="button" className="btn btn--sm" onClick={() => setCreating(true)}>
          New project
        </button>
      )}

      <span className="sr-only" aria-live="polite">
        {projectAnnouncement(state)}
      </span>
    </section>
  );
}

/**
 * The global top-bar chip. It opens the same project list as the rail select
 * and carries the listbox keyboard contract: arrows move, Enter selects, Esc
 * closes and returns focus to the trigger.
 */
export function ProjectChip() {
  const state = useProjects();
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const active = activeProjectOf(state);
  const options = visibleProjects(state);

  const close = useCallback((): void => {
    setOpen(false);
    setCreating(false);
  }, []);

  const choose = (id: string | null): void => {
    close();
    void setActiveProject(id);
    triggerRef.current?.focus();
  };

  useEffect(() => {
    if (!open) return undefined;

    const handlePointerDown = (event: PointerEvent): void => {
      if (rootRef.current !== null && event.target instanceof Node) {
        if (!rootRef.current.contains(event.target)) close();
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, [open, close]);

  useEffect(() => {
    if (!open) return;
    const selected =
      menuRef.current?.querySelector<HTMLElement>('[role="option"][aria-selected="true"]') ??
      menuRef.current?.querySelector<HTMLElement>('[role="option"]');
    selected?.focus();
  }, [open]);

  const moveFocus = (direction: 1 | -1 | 'first' | 'last'): void => {
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? [],
    );
    if (items.length === 0) return;

    const currentIndex = items.findIndex((item) => item === document.activeElement);
    let nextIndex = 0;
    if (direction === 'first') nextIndex = 0;
    else if (direction === 'last') nextIndex = items.length - 1;
    else if (currentIndex === -1) nextIndex = direction === 1 ? 0 : items.length - 1;
    else nextIndex = (currentIndex + direction + items.length) % items.length;
    items[nextIndex]?.focus();
  };

  const handleMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      triggerRef.current?.focus();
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

  return (
    <div className="project-chip" ref={rootRef} style={{ position: 'relative' }}>
      <button
        ref={triggerRef}
        type="button"
        className="chip"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`Project: ${active === undefined ? 'All projects' : projectLabel(active)}`}
        onClick={() => {
          if (open) close();
          else setOpen(true);
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' && !open) {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        <span aria-hidden="true" style={{ opacity: 0.65 }}>
          Project
        </span>
        <strong style={{ fontWeight: 600 }}>
          {active === undefined ? 'All projects' : active.name}
        </strong>
        {active?.archivedAt == null ? null : (
          <span className="field__hint" style={{ margin: 0 }}>
            archived
          </span>
        )}
      </button>

      {open ? (
        <div
          ref={menuRef}
          role="listbox"
          aria-label="Projects"
          tabIndex={-1}
          onKeyDown={handleMenuKeyDown}
          style={{
            position: 'absolute',
            top: 'calc(100% + 6px)',
            right: 0,
            zIndex: 70,
            display: 'grid',
            gap: 2,
            minWidth: 240,
            maxHeight: 360,
            overflowY: 'auto',
            padding: 6,
            border: '1px solid var(--line-strong)',
            borderRadius: 'var(--radius-md)',
            background: 'var(--panel)',
            boxShadow: 'var(--shadow-card)',
          }}
        >
          <button
            type="button"
            role="option"
            aria-selected={state.activeId === null}
            className={state.activeId === null ? 'chip chip--active' : 'chip'}
            style={{ justifyContent: 'flex-start' }}
            onClick={() => choose(null)}
          >
            All projects
          </button>
          {options.map((project) => (
            <button
              key={project.id}
              type="button"
              role="option"
              aria-selected={state.activeId === project.id}
              className={state.activeId === project.id ? 'chip chip--active' : 'chip'}
              style={{
                justifyContent: 'space-between',
                opacity: project.archivedAt === null ? 1 : 0.6,
              }}
              onClick={() => choose(project.id)}
            >
              <span>{project.name}</span>
              <span className="field__hint" style={{ margin: 0 }}>
                {project.archivedAt === null ? '' : 'archived · '}
                {project.sourceCount}
              </span>
            </button>
          ))}

          {creating ? (
            <div style={{ padding: 4 }}>
              <NewProjectForm compact onCreated={close} onCancel={() => setCreating(false)} />
            </div>
          ) : (
            <button
              type="button"
              className="chip"
              style={{ justifyContent: 'flex-start' }}
              onClick={() => setCreating(true)}
            >
              New project…
            </button>
          )}
        </div>
      ) : null}

      <span className="sr-only" aria-live="polite">
        {projectAnnouncement(state)}
      </span>
    </div>
  );
}
