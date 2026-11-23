/**
 * "Add from library" panel for the project-scoped reader chooser.
 *
 * It lists the papers already in the library that are not members of the
 * active project yet, searched with the same title/author/year filter as the
 * chooser. One `Add` files the paper into the project, refreshes the project
 * store and asks the chooser to reload, so the row leaves this panel and the
 * paper appears in the scoped list behind it.
 */

import { useEffect, useMemo, useState } from 'react';
import { messageFor } from '../../lib/errors';
import { addProjectSource, listProjectSources } from '../../services/projects';
import { listSources } from '../../services/sources';
import { refreshProjects } from '../projects/projectStore';
import {
  authorLine,
  filterReaderPapers,
  paperFromRow,
  papersNotInProject,
  type ReaderPaper,
} from './readerSelectModel';

type LoadStatus = 'loading' | 'ready' | 'error';

const SKELETON_ROWS = [0, 1, 2];

export interface ReaderAddPapersProps {
  projectId: string;
  projectName: string;
  /** The chooser reloads its scoped list. */
  onAdded: () => void;
  onClose: () => void;
}

export default function ReaderAddPapers({
  projectId,
  projectName,
  onAdded,
  onClose,
}: ReaderAddPapersProps) {
  const [papers, setPapers] = useState<ReaderPaper[]>([]);
  const [memberIds, setMemberIds] = useState<ReadonlySet<string>>(() => new Set());
  const [status, setStatus] = useState<LoadStatus>('loading');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [query, setQuery] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ paper: ReaderPaper; message: string } | null>(null);

  useEffect(() => {
    let active = true;
    setStatus('loading');
    setLoadError(null);

    Promise.all([listSources(), listProjectSources(projectId)])
      .then(([rows, ids]) => {
        if (!active) return;
        setPapers(rows.map(paperFromRow));
        setMemberIds(new Set(ids));
        setStatus('ready');
      })
      .catch((caught: unknown) => {
        if (!active) return;
        setPapers([]);
        setMemberIds(new Set());
        setLoadError(messageFor(caught));
        setStatus('error');
      });

    return () => {
      active = false;
    };
  }, [projectId, reloadToken]);

  const available = useMemo(() => papersNotInProject(papers, memberIds), [papers, memberIds]);
  const visible = useMemo(() => filterReaderPapers(available, query), [available, query]);

  const add = (paper: ReaderPaper): void => {
    if (busyId !== null) return;
    setBusyId(paper.id);
    setFeedback(null);
    setFailure(null);

    addProjectSource(projectId, paper.id)
      .then((membership) => {
        setMemberIds((current) => new Set(current).add(paper.id));
        setFeedback(membership.added ? `Added ${paper.title}.` : 'Already in project.');
        void refreshProjects();
        onAdded();
      })
      .catch((caught: unknown) => {
        setFailure({ paper, message: messageFor(caught) });
      })
      .finally(() => {
        setBusyId(null);
      });
  };

  return (
    <section className="reader-select__panel" aria-label={`Add papers to ${projectName}`}>
      <div className="reader-select__panel-head">
        <h2 className="reader-select__panel-title">Add papers to {projectName}</h2>
        <button type="button" className="btn btn--sm" onClick={onClose}>
          Close
        </button>
      </div>

      <p className="reader-select__panel-hint">
        Papers already in the library that are not in this project yet.
      </p>

      <input
        className="reader-select__input reader-select__panel-search"
        type="search"
        value={query}
        placeholder="Search the rest of the library"
        aria-label="Filter library papers"
        onChange={(event) => setQuery(event.target.value)}
      />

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
        <div className="reader-select__panel-error" role="alert">
          <p>{loadError}</p>
          <button
            type="button"
            className="btn btn--sm"
            onClick={() => setReloadToken((token) => token + 1)}
          >
            Retry
          </button>
        </div>
      ) : available.length === 0 ? (
        <p className="reader-select__panel-empty">No other papers in the library.</p>
      ) : visible.length === 0 ? (
        <div className="reader-select__panel-empty">
          <p>No papers match “{query.trim()}”.</p>
          <button type="button" className="btn btn--sm" onClick={() => setQuery('')}>
            Clear search
          </button>
        </div>
      ) : (
        <ul className="reader-select__add-list" aria-label="Papers you can add">
          {visible.map((paper) => (
            <li className="reader-select__add-row" key={paper.id}>
              <span className="reader-select__add-text">
                <span className="reader-select__add-title">{paper.title}</span>
                <span className="reader-select__row-meta">
                  <span>{authorLine(paper.authors)}</span>
                  {paper.year === null ? null : <span>{paper.year}</span>}
                </span>
              </span>
              <button
                type="button"
                className="btn btn--sm"
                aria-label={`Add ${paper.title}`}
                disabled={busyId !== null}
                onClick={() => add(paper)}
              >
                {busyId === paper.id ? 'Adding…' : 'Add'}
              </button>
            </li>
          ))}
        </ul>
      )}

      {failure === null ? null : (
        <div className="reader-select__panel-error" role="alert">
          <p>{failure.message}</p>
          <button
            type="button"
            className="btn btn--sm"
            disabled={busyId !== null}
            onClick={() => add(failure.paper)}
          >
            Retry
          </button>
        </div>
      )}

      {feedback === null ? null : (
        <p className="reader-select__feedback" role="status">
          {feedback}
        </p>
      )}
    </section>
  );
}
