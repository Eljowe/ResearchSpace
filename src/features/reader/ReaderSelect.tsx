/**
 * Reader chooser: the `/reader` route without a paper.
 *
 * The route used to fall back to the seeded sample article, which made an
 * unselected reader look like a random paper had been opened. Now the route
 * asks which paper to open, listing the library's papers with a small search.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { repository } from '../../db/memory';
import type { Source } from '../../lib/db/types';
import { messageFor } from '../../lib/errors';
import type { SourceListRow } from '../../services/contracts';
import { isTauriRuntime } from '../../services/ipc';
import { listSources } from '../../services/sources';
import { filterReaderPapers, type ReaderPaper } from './readerSelectModel';
import './reader-select.css';

type ListStatus = 'loading' | 'ready' | 'error';

const SKELETON_ROWS = [0, 1, 2, 3, 4, 5];

function paperFromSource(source: Source): ReaderPaper {
  return {
    id: source.id,
    title: source.title,
    authors: [...source.authors],
    year: source.year,
  };
}

function paperFromRow(row: SourceListRow): ReaderPaper {
  return {
    id: row.id,
    title: row.title,
    authors: row.authors.split('; ').filter((part) => part.length > 0),
    year: row.year,
  };
}

function authorLine(authors: readonly string[]): string {
  if (authors.length === 0) return 'Unknown authors';
  if (authors.length <= 2) return authors.join(', ');
  return `${authors[0]}, ${authors[1]} et al.`;
}

export default function ReaderSelect() {
  const navigate = useNavigate();
  const isDesktop = isTauriRuntime();
  const [papers, setPapers] = useState<ReaderPaper[]>(() =>
    isDesktop ? [] : repository.listSources().map(paperFromSource),
  );
  const [status, setStatus] = useState<ListStatus>(isDesktop ? 'loading' : 'ready');
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [reloadToken, setReloadToken] = useState(0);
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    searchRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!isDesktop) return undefined;

    let active = true;
    setStatus('loading');
    setError(null);

    listSources()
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
  }, [isDesktop, reloadToken]);

  const visible = useMemo(() => filterReaderPapers(papers, query), [papers, query]);

  const openPaper = (id: string): void => {
    navigate(`/reader/${encodeURIComponent(id)}`);
  };

  const clearSearch = (): void => {
    setQuery('');
    searchRef.current?.focus();
  };

  return (
    <div className="reader-select">
      <div className="reader-select__inner">
        <div className="reader-select__head">
          <h1 className="reader-select__title">Open a paper</h1>
          <p className="reader-select__sub">
            Choose a paper from your library to read, annotate and brief.
          </p>
        </div>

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
            <div className="reader-select__state">
              <p>No papers yet. Import one in the Library.</p>
              <Link className="btn btn--ghost" to="/">
                Open the Library
              </Link>
            </div>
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
    </div>
  );
}
