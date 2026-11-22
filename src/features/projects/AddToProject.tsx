/**
 * Add-to-project affordances (TASKS M7-05).
 *
 * A paper can join several projects; adding it to the one it already belongs to
 * is a no-op reported as "Already in project", never a duplicate membership.
 * The same menu backs the inspector, a library row and the empty-state picker.
 */

import { useEffect, useRef, useState } from 'react';
import { repository } from '../../db/memory';
import { describeError } from '../../lib/errors';
import type { Source } from '../../lib/db/types';
import { isTauriRuntime } from '../../services/ipc';
import { addProjectSource, listProjectSources } from '../../services/projects';
import { listSources } from '../../services/sources';
import { sourceFromRow } from '../export/exportModel';
import { NewProjectForm, visibleProjects } from './ProjectSwitcher';
import { refreshProjects, useProjects } from './projectStore';

function errorText(caught: unknown): string {
  return describeError(caught);
}

export interface AddToProjectButtonProps {
  sourceId: string;
  /** Accessible label for the trigger, usually naming the paper. */
  label?: string;
  /** The inspector shows "In 2 projects"; rows stay compact. */
  showCount?: boolean;
  compact?: boolean;
  onAdded?: () => void;
}

export function AddToProjectButton({
  sourceId,
  label,
  showCount = false,
  compact = false,
  onAdded,
}: AddToProjectButtonProps) {
  const state = useProjects();
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [projectCount, setProjectCount] = useState<number | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const options = visibleProjects(state);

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
      if (rootRef.current !== null && event.target instanceof Node) {
        if (!rootRef.current.contains(event.target)) {
          setOpen(false);
          setCreating(false);
        }
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, [open]);

  const add = (projectId: string, projectName: string): void => {
    if (busy) return;
    setBusy(true);
    setFeedback(null);

    void addProjectSource(projectId, sourceId)
      .then(async (membership) => {
        setFeedback(membership.added ? `Added to ${projectName}.` : 'Already in project.');
        setOpen(false);
        setCreating(false);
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
        type="button"
        className="btn btn--sm"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label ?? 'Add to project'}
        disabled={busy}
        onClick={() => {
          setOpen((current) => !current);
          setFeedback(null);
        }}
      >
        {compact ? '+ Project' : 'Add to project'}
      </button>

      {showCount && projectCount !== null && projectCount > 0 ? (
        <span className="field__hint" style={{ margin: 0, alignSelf: 'center' }}>
          In {projectCount} {projectCount === 1 ? 'project' : 'projects'}
        </span>
      ) : null}

      {open ? (
        <div
          role="menu"
          aria-label="Add to project"
          style={{
            position: 'absolute',
            top: 'calc(100% + 4px)',
            left: 0,
            zIndex: 60,
            display: 'grid',
            gap: 2,
            minWidth: 220,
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
                style={{ justifyContent: 'space-between' }}
                disabled={busy}
                onClick={() => add(project.id, project.name)}
              >
                <span>{project.name}</span>
                <span className="field__hint" style={{ margin: 0 }}>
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
        </div>
      ) : null}

      {feedback === null ? null : (
        <span
          role="status"
          className="field__hint"
          style={{ margin: 0, alignSelf: 'center', color: 'var(--fg-muted)' }}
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
