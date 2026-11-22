/**
 * Project switchers (TASKS M7-04, UX section 3.1).
 *
 * One menu drives both controls: the rail `<select>` above Collections and the
 * global chip in the top bar. "All projects" is the default; archived projects
 * are never selectable and leave the list as soon as they are archived. If the
 * active project was archived, the store falls back to "All projects". Every
 * switch is announced in a live region and persisted through the settings
 * service by `projectStore`. Rename and archive act on the active project with
 * inline disclosure rather than a modal.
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
  archiveProject,
  refreshProjects,
  renameProject,
  setActiveProject,
  unarchiveProject,
  useProjects,
  type ProjectsSnapshot,
} from './projectStore';

/** Projects the switchers show: archived ones are never selectable. */
export function visibleProjects(state: ProjectsSnapshot): ProjectRecord[] {
  return state.projects.filter((project) => project.archivedAt === null);
}

/** Archived projects offered for restore; empty means the section is not shown. */
export function archivedProjects(state: ProjectsSnapshot): ProjectRecord[] {
  return state.projects.filter((project) => project.archivedAt !== null);
}

function projectLabel(project: ProjectRecord): string {
  return project.name;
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

type ProjectActionMode = 'idle' | 'rename' | 'archive';

/** Inline rename and archive controls for the active project. */
export function ProjectActions({ project }: { project: ProjectRecord }) {
  const fieldId = useId();
  const [mode, setMode] = useState<ProjectActionMode>('idle');
  const [name, setName] = useState(project.name);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setMode('idle');
    setName(project.name);
    setError(null);
  }, [project.id, project.name]);

  const submitRename = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const trimmed = name.trim();
    if (busy) return;
    if (trimmed.length === 0) {
      setError('A project name is required.');
      return;
    }
    if (trimmed === project.name) {
      setMode('idle');
      return;
    }

    setBusy(true);
    setError(null);
    void renameProject(project.id, trimmed)
      .then(() => {
        setMode('idle');
      })
      .catch((caught: unknown) => {
        setError(errorText(caught));
      })
      .finally(() => {
        setBusy(false);
      });
  };

  const confirmArchive = (): void => {
    if (busy) return;
    setBusy(true);
    setError(null);
    void archiveProject(project.id)
      .then(() => {
        setMode('idle');
      })
      .catch((caught: unknown) => {
        setError(errorText(caught));
      })
      .finally(() => {
        setBusy(false);
      });
  };

  if (mode === 'rename') {
    return (
      <form
        onSubmit={submitRename}
        aria-label={`Rename ${project.name}`}
        style={{ display: 'grid', gap: 4 }}
      >
        <label className="field__label" htmlFor={`${fieldId}-rename`}>
          Rename project
        </label>
        <div className="form-row" style={{ gap: 6 }}>
          <input
            id={`${fieldId}-rename`}
            className="input"
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={PROJECT_NAME_MAX_LENGTH}
            autoComplete="off"
            autoFocus
            disabled={busy}
          />
          <button type="submit" className="btn btn--sm" disabled={busy || name.trim().length === 0}>
            {busy ? 'Saving…' : 'Save'}
          </button>
          <button
            type="button"
            className="btn btn--sm"
            onClick={() => setMode('idle')}
            disabled={busy}
          >
            Cancel
          </button>
        </div>
        {error === null ? null : (
          <p className="field__hint" role="alert" style={{ margin: 0, color: 'var(--danger)' }}>
            {error}
          </p>
        )}
      </form>
    );
  }

  if (mode === 'archive') {
    return (
      <div role="group" aria-label={`Archive ${project.name}`} style={{ display: 'grid', gap: 4 }}>
        <p className="field__hint" style={{ margin: 0 }}>
          Archive “{project.name}”? Its papers and notes stay in the library.
        </p>
        <div className="form-row" style={{ gap: 6 }}>
          <button type="button" className="btn btn--sm" onClick={confirmArchive} disabled={busy}>
            {busy ? 'Archiving…' : 'Archive'}
          </button>
          <button
            type="button"
            className="btn btn--sm"
            onClick={() => setMode('idle')}
            disabled={busy}
          >
            Cancel
          </button>
        </div>
        {error === null ? null : (
          <p className="field__hint" role="alert" style={{ margin: 0, color: 'var(--danger)' }}>
            {error}
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="form-row" style={{ gap: 6 }}>
      <button type="button" className="btn btn--sm" onClick={() => setMode('rename')}>
        Rename
      </button>
      <button type="button" className="btn btn--sm" onClick={() => setMode('archive')}>
        Archive
      </button>
    </div>
  );
}

/** The rail-mounted native select, above Collections in the library sidebar. */
export function ProjectSelect() {
  const state = useProjects();
  const [creating, setCreating] = useState(false);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const active = activeProjectOf(state);
  const options = visibleProjects(state);
  const archived = archivedProjects(state);

  const restore = (id: string): void => {
    if (restoringId !== null) return;
    setRestoringId(id);
    setRestoreError(null);
    void unarchiveProject(id)
      .catch((caught: unknown) => {
        setRestoreError(errorText(caught));
      })
      .finally(() => {
        setRestoringId(null);
      });
  };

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

      {archived.length === 0 ? null : (
        <div role="group" aria-label="Archived projects" style={{ display: 'grid', gap: 4 }}>
          <p className="field__label" style={{ margin: 0 }}>
            Archived
          </p>
          {archived.map((project) => (
            <div key={project.id} className="form-row" style={{ gap: 6, alignItems: 'center' }}>
              <span
                style={{
                  flex: 1,
                  minWidth: 0,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {projectLabel(project)}
              </span>
              <button
                type="button"
                className="btn btn--sm"
                aria-label={`Restore ${project.name}`}
                onClick={() => restore(project.id)}
                disabled={restoringId !== null}
              >
                {restoringId === project.id ? 'Restoring…' : 'Restore'}
              </button>
            </div>
          ))}
          {restoreError === null ? null : (
            <p className="field__hint" role="alert" style={{ margin: 0, color: 'var(--danger)' }}>
              {restoreError}
            </p>
          )}
        </div>
      )}

      {active !== undefined && !creating ? <ProjectActions project={active} /> : null}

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
    if (
      event.target instanceof HTMLElement &&
      event.target.closest('input, textarea, select, form') !== null
    ) {
      return;
    }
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
              style={{ justifyContent: 'space-between' }}
              onClick={() => choose(project.id)}
            >
              <span>{project.name}</span>
              <span className="field__hint" style={{ margin: 0 }}>
                {project.sourceCount}
              </span>
            </button>
          ))}

          {active !== undefined && !creating ? (
            <div style={{ padding: 4 }}>
              <ProjectActions project={active} />
            </div>
          ) : null}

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
