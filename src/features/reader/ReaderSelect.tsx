/**
 * Reader chooser: the `/reader` route without a paper.
 *
 * The list follows the active project: a project shows only its papers, while
 * "All papers" shows the whole library. The scope row names and switches it,
 * and the action row offers the two ways a paper reaches the list — importing
 * a new file into the project, or filing a paper the library already has.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { messageFor } from '../../lib/errors';
import { listSources } from '../../services/sources';
import ImportDialog from '../library/ImportDialog';
import { visibleProjects } from '../projects/ProjectSwitcher';
import { setActiveProject, useProjects } from '../projects/projectStore';
import ReaderAddPapers from './ReaderAddPapers';
import {
  authorLine,
  chooserSubtitle,
  emptyProjectMessage,
  filterReaderPapers,
  paperFromRow,
  type ReaderPaper,
} from './readerSelectModel';
import './reader-select.css';

type ListStatus = 'loading' | 'ready' | 'error';

const SKELETON_ROWS = [0, 1, 2, 3, 4, 5];

export default function ReaderSelect() {
  const navigate = useNavigate();
  const projects = useProjects();
  const activeId = projects.activeId;
  const activeProject = projects.projects.find((project) => project.id === activeId);
  const [papers, setPapers] = useState<ReaderPaper[]>([]);
  const [status, setStatus] = useState<ListStatus>('loading');
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [reloadToken, setReloadToken] = useState(0);
  const [importOpen, setImportOpen] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const importTrigger = useRef<HTMLButtonElement>(null);
  // The import dialog files the paper into its project after `onFinished`, so
  // the membership write lands later; the next projects refresh then asks for
  // one more list load so a desktop scoped list gains the imported paper.
  const membershipReloadPending = useRef(false);

  useEffect(() => {
    searchRef.current?.focus();
  }, []);

  useEffect(() => {
    if (projects.status === 'loading') return undefined;

    let active = true;
    setStatus('loading');
    setError(null);

    listSources(activeId === null ? {} : { projectId: activeId })
      .then((rows) => {
        if (!active) return;
        setPapers(rows.map(paperFromRow));
        setStatus('ready');
      })
      .catch((caught: unknown) => {
        if (!active) return;
        setPapers([]);
        setError(messageFor(caught));
        setStatus('error');
      });

    return () => {
      active = false;
    };
  }, [projects.status, activeId, reloadToken]);

  useEffect(() => {
    if (!membershipReloadPending.current) return;
    membershipReloadPending.current = false;
    setReloadToken((token) => token + 1);
  }, [projects.activeMembers]);

  const visible = useMemo(() => filterReaderPapers(papers, query), [papers, query]);

  const openPaper = (id: string): void => {
    navigate(`/reader/${encodeURIComponent(id)}`);
  };

  // Closing the dialog puts focus back on the control that opened it, as the
  // Library page does; importing a paper then follows the same row open path.
  const closeImport = useCallback((): void => {
    setImportOpen(false);
    importTrigger.current?.focus();
  }, []);

  const clearSearch = (): void => {
    setQuery('');
    searchRef.current?.focus();
  };

  const changeScope = async (value: string): Promise<void> => {
    setAddOpen(false);
    setNotice(null);
    await setActiveProject(value === '' ? null : value);
  };

  const importFinished = (): void => {
    membershipReloadPending.current = true;
    setReloadToken((token) => token + 1);
  };

  return (
    <div className="reader-select">
      <div className="reader-select__inner">
        <div className="reader-select__head">
          <h1 className="reader-select__title">Open a paper</h1>
          <p className="reader-select__sub">{chooserSubtitle(activeProject?.name ?? null)}</p>
        </div>

        <div className="reader-select__scope">
          <label
            className="field__label reader-select__scope-label"
            htmlFor="reader-project-select"
          >
            Project
          </label>
          <select
            id="reader-project-select"
            className="reader-select__scope-select"
            value={activeId ?? ''}
            onChange={(event) => {
              void changeScope(event.target.value);
            }}
          >
            <option value="">All papers</option>
            {visibleProjects(projects).map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
        </div>

        <div className="reader-select__actions">
          <button
            type="button"
            ref={importTrigger}
            className="btn btn--sm"
            onClick={() => {
              setNotice(null);
              setImportOpen(true);
            }}
          >
            Import…
          </button>
          <button
            type="button"
            className="btn btn--sm"
            disabled={activeId === null}
            title={activeId === null ? 'Choose a project first.' : undefined}
            aria-describedby={activeId === null ? 'reader-scope-hint' : undefined}
            onClick={() => {
              setNotice(null);
              setAddOpen((open) => !open);
            }}
          >
            Add from library…
          </button>
          {activeId === null ? (
            <span className="field__hint reader-select__scope-hint" id="reader-scope-hint">
              Choose a project first.
            </span>
          ) : null}
        </div>

        {notice === null ? null : (
          <p className="reader-select__notice" role="alert">
            {notice}
          </p>
        )}

        {addOpen && activeProject !== undefined ? (
          <ReaderAddPapers
            projectId={activeProject.id}
            projectName={activeProject.name}
            onAdded={() => setReloadToken((token) => token + 1)}
            onClose={() => setAddOpen(false)}
          />
        ) : null}

        <div className="reader-select__search">
          <input
            ref={searchRef}
            className="reader-select__input"
            type="search"
            value={query}
            placeholder="Search by title, author or year"
            aria-label="Filter papers"
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>

        <div className="reader-select__body">
          {status === 'loading' ? (
            <>
              <div className="reader-select__skeleton-list" aria-hidden="true">
                {SKELETON_ROWS.map((row) => (
                  <div className="reader-select__skeleton" key={row}>
                    <span className="reader-select__skeleton-title" />
                    <span className="reader-select__skeleton-meta" />
                  </div>
                ))}
              </div>
              <p className="sr-only" role="status">
                Loading papers…
              </p>
            </>
          ) : status === 'error' ? (
            <div className="reader-select__state" role="alert">
              <p>{error}</p>
              <button
                type="button"
                className="btn btn--ghost"
                onClick={() => setReloadToken((token) => token + 1)}
              >
                Retry
              </button>
            </div>
          ) : papers.length === 0 ? (
            activeProject === undefined ? (
              <div className="reader-select__state">
                <p>No papers yet. Import one in the Library.</p>
                <Link className="btn btn--ghost" to="/">
                  Open the Library
                </Link>
              </div>
            ) : (
              <div className="reader-select__state">
                <p>{emptyProjectMessage(activeProject.name)}</p>
              </div>
            )
          ) : visible.length === 0 ? (
            <div className="reader-select__state">
              <p>No papers match “{query.trim()}”.</p>
              <button type="button" className="btn btn--ghost" onClick={clearSearch}>
                Clear search
              </button>
            </div>
          ) : (
            <ul className="reader-select__list" aria-label="Papers">
              {visible.map((paper) => (
                <li className="reader-select__item" key={paper.id}>
                  <button
                    type="button"
                    className="reader-select__row"
                    onClick={() => openPaper(paper.id)}
                  >
                    <span className="reader-select__row-title">{paper.title}</span>
                    <span className="reader-select__row-meta">
                      <span>{authorLine(paper.authors)}</span>
                      {paper.year === null ? null : <span>{paper.year}</span>}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      {importOpen ? (
        <ImportDialog
          defaultProjectId={activeId}
          onFinished={importFinished}
          onDuplicate={() => importFinished()}
          onProblem={(message) => setNotice(message)}
          onOpen={(sourceId) => {
            closeImport();
            openPaper(sourceId);
          }}
          onClose={closeImport}
        />
      ) : null}
    </div>
  );
}
