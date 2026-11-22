import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { SearchIcon } from '../../components/Icons';
import { messageFor } from '../../lib/errors';
import type { SearchHit } from '../../services/contracts';
import { searchAll } from '../../services/search';
import { activeProjectOf, useProjects } from '../projects/projectStore';
import { groupSearchResults, searchHitPath, splitSnippetMarks } from './searchModel';
import './search.css';

const SUGGESTIONS = ['routing', 'transformers', 'retrieval', 'attention'];
const DEBOUNCE_MS = 200;

type SearchState = 'idle' | 'loading' | 'ready' | 'failed';

function HighlightedSnippet({ snippet }: { snippet: string }) {
  const segments = splitSnippetMarks(snippet);
  if (segments.length === 0) {
    return <div className="search-result__snippet">No preview available.</div>;
  }

  return (
    <div className="search-result__snippet">
      {segments.map((segment, index) =>
        segment.marked ? (
          <mark
            key={index}
            style={{
              background: 'var(--highlight)',
              color: 'inherit',
              borderRadius: 2,
              padding: '0 2px',
            }}
          >
            {segment.text}
          </mark>
        ) : (
          <span key={index}>{segment.text}</span>
        ),
      )}
    </div>
  );
}

export default function Search() {
  const [params, setParams] = useSearchParams();
  const urlQuery = (params.get('q') ?? '').trim();
  const projects = useProjects();
  const activeProject = activeProjectOf(projects);
  const activeId = projects.activeId;

  const [draft, setDraft] = useState(urlQuery);
  const [state, setState] = useState<SearchState>('idle');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [hasIndexedBody, setHasIndexedBody] = useState<boolean | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [widen, setWiden] = useState(false);

  // A project switch returns the results header to the scoped view.
  useEffect(() => {
    setWiden(false);
  }, [activeId]);

  const scopeId = widen ? undefined : (activeId ?? undefined);

  useEffect(() => {
    setDraft(urlQuery);
  }, [urlQuery]);

  // 200 ms debounce: typing updates the URL, and the URL is the search input's
  // single source of truth, so reloads and back/forward links work.
  useEffect(() => {
    if (draft.trim() === urlQuery) return undefined;

    const timer = window.setTimeout(() => {
      const next = new URLSearchParams(params);
      const trimmed = draft.trim();
      if (trimmed.length === 0) next.delete('q');
      else next.set('q', trimmed);
      setParams(next, { replace: true });
    }, DEBOUNCE_MS);

    return () => window.clearTimeout(timer);
  }, [draft, urlQuery, params, setParams]);

  useEffect(() => {
    if (urlQuery.length === 0) {
      setState('idle');
      setHits([]);
      setError(null);
      return undefined;
    }

    let cancelled = false;
    setState('loading');
    setError(null);
    setHits([]);

    searchAll(urlQuery, 50, scopeId)
      .then((response) => {
        if (cancelled) return;
        setHits(response.hits);
        setHasIndexedBody(response.hasIndexedBody);
        setState('ready');
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        setHits([]);
        setState('failed');
        setError(messageFor(caught));
      });

    return () => {
      cancelled = true;
    };
  }, [urlQuery, reloadToken, scopeId]);

  const groups = useMemo(() => groupSearchResults(hits), [hits]);
  const total = hits.length;

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const next = new URLSearchParams(params);
    const trimmed = draft.trim();
    if (trimmed.length === 0) next.delete('q');
    else next.set('q', trimmed);
    setParams(next, { replace: true });
  };

  return (
    <div className="page">
      <div className="page__head">
        <div className="page__head-main">
          <h1 className="page__title">
            {urlQuery.length === 0 ? 'Search the workspace' : `Results for “${urlQuery}”`}
          </h1>
          <p className="page__sub">
            {urlQuery.length === 0
              ? 'Titles, authors, venues, full paper text, and note bodies.'
              : `${total} ${total === 1 ? 'result' : 'results'} across papers and notes`}
          </p>
          {activeId !== null ? (
            <div
              className="chip-row"
              style={{ marginTop: 8 }}
              role="group"
              aria-label="Search scope"
            >
              <span className="field__hint" style={{ margin: 0 }}>
                Project: {activeProject?.name ?? 'unknown'}
              </span>
              <button
                type="button"
                className={widen ? 'chip chip--active' : 'chip'}
                aria-pressed={widen}
                onClick={() => setWiden((current) => !current)}
                title="Widen this query without switching the active project"
              >
                All projects
              </button>
            </div>
          ) : null}
        </div>
      </div>

      <div className="page__body">
        <div className="search-page">
          <form role="search" className="form-row" style={{ gap: 8 }} onSubmit={handleSubmit}>
            <input
              className="input"
              style={{ flex: 1 }}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              placeholder="Search papers and notes…"
              aria-label="Search papers and notes"
              autoFocus
            />
            <button type="submit" className="btn" disabled={draft.trim().length === 0}>
              <SearchIcon size={14} />
              Search
            </button>
          </form>

          {state === 'ready' && hasIndexedBody === false ? (
            <p className="field__hint" role="status" style={{ marginTop: 10 }}>
              Paper text is indexed when a paper is imported. Papers imported earlier are searchable
              by title, authors, and abstract.
            </p>
          ) : null}

          {state === 'loading' ? (
            <p className="field__hint" role="status" style={{ marginTop: 10 }}>
              Searching…
            </p>
          ) : null}

          {state === 'failed' ? (
            <div className="library-notice" role="alert" style={{ marginTop: 10 }}>
              <p>Search index unavailable. {error}</p>
              <button
                type="button"
                className="btn btn--sm"
                onClick={() => setReloadToken((token) => token + 1)}
              >
                Retry
              </button>
            </div>
          ) : null}

          {urlQuery.length === 0 ? (
            <div className="chip-row" style={{ marginTop: 18 }}>
              {SUGGESTIONS.map((suggestion) => (
                <Link
                  key={suggestion}
                  className="chip"
                  to={`/search?q=${encodeURIComponent(suggestion)}`}
                >
                  <SearchIcon size={12} />
                  {suggestion}
                </Link>
              ))}
            </div>
          ) : null}

          {urlQuery.length > 0 && state === 'ready' && total === 0 ? (
            <div className="empty">
              <SearchIcon size={22} />
              <p>No matches for “{urlQuery}”.</p>
              <p className="muted" style={{ fontSize: 11.5 }}>
                Search inside PDF text requires extraction to be complete.
              </p>
            </div>
          ) : null}

          {groups.sources.length > 0 ? (
            <section className="search-group" aria-label="Papers">
              <h2 className="search-group__title">
                Papers <span className="mono">{groups.sources.length}</span>
              </h2>
              {groups.sources.map((hit) => (
                <Link className="search-result" key={hit.id} to={searchHitPath(hit)}>
                  <div className="search-result__title">{hit.title}</div>
                  <HighlightedSnippet snippet={hit.snippet} />
                  <div className="search-result__meta">Open paper in the reader</div>
                </Link>
              ))}
            </section>
          ) : null}

          {groups.notes.length > 0 ? (
            <section className="search-group" aria-label="Notes">
              <h2 className="search-group__title">
                Notes <span className="mono">{groups.notes.length}</span>
              </h2>
              {groups.notes.map((hit) => (
                <Link className="search-result" key={hit.id} to={searchHitPath(hit)}>
                  <div className="search-result__title">{hit.title}</div>
                  <HighlightedSnippet snippet={hit.snippet} />
                  <div className="search-result__meta">Open this note</div>
                </Link>
              ))}
            </section>
          ) : null}
        </div>
      </div>
    </div>
  );
}
