import { useMemo } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { SearchIcon } from '../../components/Icons';
import { StatusChip } from '../../components/StatusChip';
import { repository } from '../../db/memory';
import { truncateWords } from '../../lib/text/sentences';

const SUGGESTIONS = ['routing', 'transformers', 'retrieval', 'attention'];

export default function Search() {
  const [params] = useSearchParams();
  const query = (params.get('q') ?? '').trim();
  const needle = query.toLowerCase();

  const sources = useMemo(() => repository.listSources(), []);
  const notes = useMemo(() => repository.listNotes(), []);

  const sourceHits = useMemo(() => {
    if (needle.length === 0) return [];
    return sources.filter((source) => {
      const haystack = [
        source.title,
        source.authors.join(' '),
        source.venue,
        source.tags.join(' '),
        String(source.year ?? ''),
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(needle);
    });
  }, [sources, needle]);

  const noteHits = useMemo(() => {
    if (needle.length === 0) return [];
    return notes.filter((note) =>
      `${note.title} ${note.body} ${note.tags.join(' ')}`.toLowerCase().includes(needle),
    );
  }, [notes, needle]);

  const total = sourceHits.length + noteHits.length;

  return (
    <div className="page">
      <div className="page__head">
        <div className="page__head-main">
          <p className="eyebrow">Search</p>
          <h1 className="page__title">
            {query.length === 0 ? 'Search the workspace' : `Results for “${query}”`}
          </h1>
          <p className="page__sub">
            {query.length === 0
              ? 'Titles, authors, venues, tags, and note bodies. Full-text search arrives with the desktop index.'
              : `${total} ${total === 1 ? 'result' : 'results'} across sources and notes`}
          </p>
        </div>
      </div>

      <div className="page__body">
        <div className="search-page">
          {query.length === 0 ? (
            <div className="card settings__card">
              <p className="eyebrow">Try a query</p>
              <div className="chip-row" style={{ marginTop: 10 }}>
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
            </div>
          ) : null}

          {query.length > 0 && total === 0 ? (
            <div className="empty">
              <SearchIcon size={22} />
              <p>Nothing matched “{query}”.</p>
              <p className="muted" style={{ fontSize: 11.5 }}>
                Source text is not indexed yet; try an author, title, or tag.
              </p>
            </div>
          ) : null}

          {sourceHits.length > 0 ? (
            <section className="search-group" aria-label="Sources">
              <h2 className="search-group__title">
                Sources <span className="mono">{sourceHits.length}</span>
              </h2>
              {sourceHits.map((source) => (
                <Link className="search-result" key={source.id} to={`/reader/${source.id}`}>
                  <div className="search-result__title">{source.title}</div>
                  <div className="search-result__meta">
                    {source.authors.join(', ')} · {source.year ?? '—'} · {source.venue}
                  </div>
                  <div className="tag-row" style={{ marginTop: 6 }}>
                    <StatusChip status={source.status} />
                    {source.tags.map((tag) => (
                      <span className="tag" key={tag}>
                        {tag}
                      </span>
                    ))}
                  </div>
                </Link>
              ))}
            </section>
          ) : null}

          {noteHits.length > 0 ? (
            <section className="search-group" aria-label="Notes">
              <h2 className="search-group__title">
                Notes <span className="mono">{noteHits.length}</span>
              </h2>
              {noteHits.map((note) => (
                <Link className="search-result" key={note.id} to="/notes">
                  <div className="search-result__title">{note.title}</div>
                  <div className="search-result__snippet">
                    {truncateWords(note.body, 24).replace(/\[@[^\]]+\]/g, '')}
                  </div>
                  <div className="search-result__meta mono" style={{ fontSize: 10 }}>
                    {note.tags.join(' · ')}
                  </div>
                </Link>
              ))}
            </section>
          ) : null}
        </div>
      </div>
    </div>
  );
}
