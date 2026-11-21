import { useMemo, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { StatusChip } from '../../components/StatusChip';
import { PlusIcon, UploadIcon } from '../../components/Icons';
import { repository } from '../../db/memory';
import type { Source } from '../../lib/db/types';
import { createBrowserFileStore } from '../../services/store';

type FilterId = 'all' | 'reading' | 'read' | 'queued' | 'pdf';

const FILTERS: Array<{ id: FilterId; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'reading', label: 'Reading' },
  { id: 'read', label: 'Read' },
  { id: 'queued', label: 'Queued' },
  { id: 'pdf', label: 'PDF imports' },
];

function matchesFilter(source: Source, filter: FilterId): boolean {
  if (filter === 'all') return true;
  if (filter === 'pdf') return source.kind === 'pdf';
  return source.status === filter;
}

function newId(): string {
  return `src-${Math.random().toString(36).slice(2, 10)}`;
}

function authorLine(authors: string[]): string {
  if (authors.length === 0) return 'Unknown authors';
  if (authors.length <= 2) return authors.join(', ');
  return `${authors[0]} et al.`;
}

export default function Library() {
  const [sources, setSources] = useState<Source[]>(() => repository.listSources());
  const [filter, setFilter] = useState<FilterId>('all');
  const [doi, setDoi] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);

  const visible = useMemo(
    () => sources.filter((source) => matchesFilter(source, filter)),
    [sources, filter],
  );

  const refresh = (message: string | null): void => {
    setSources(repository.listSources());
    setNotice(message);
  };

  const handleImport = async (): Promise<void> => {
    setImporting(true);
    try {
      const picked = await createBrowserFileStore().pickFiles({
        accept: 'application/pdf,.pdf',
        multiple: true,
      });
      if (picked.length === 0) return;

      for (const file of picked) {
        repository.addSource({
          id: newId(),
          title: file.name.replace(/\.pdf$/i, ''),
          authors: ['Unknown authors'],
          year: null,
          venue: 'Local PDF',
          status: 'queued',
          tags: ['pdf', 'unread'],
          kind: 'pdf',
          addedAt: new Date().toISOString(),
          progress: 0,
        });
      }
      refresh(
        picked.length === 1
          ? 'Imported 1 PDF. Text extraction arrives with the desktop shell.'
          : `Imported ${picked.length} PDFs. Text extraction arrives with the desktop shell.`,
      );
    } catch {
      setNotice('That file could not be read. Only local PDFs are supported.');
    } finally {
      setImporting(false);
    }
  };

  const handleAddByDoi = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const value = doi.trim();
    if (value.length === 0) return;

    const isArxiv = /arxiv/i.test(value) || /^\d{4}\.\d{4,5}/.test(value);
    repository.addSource({
      id: newId(),
      title: `Queued: ${value}`,
      authors: ['Metadata lookup pending'],
      year: null,
      venue: isArxiv ? 'arXiv' : 'DOI import',
      status: 'queued',
      tags: [isArxiv ? 'arxiv' : 'doi', 'queued'],
      kind: isArxiv ? 'arxiv' : 'doi',
      addedAt: new Date().toISOString(),
      progress: 0,
    });
    setDoi('');
    refresh(`Queued ${value}. Metadata lookup is stubbed in the browser build.`);
  };

  return (
    <div className="page">
      <div className="page__head">
        <div className="page__head-main">
          <p className="eyebrow">Library</p>
          <h1 className="page__title">Sources</h1>
          <p className="page__sub">
            {sources.length} papers · {visible.length} shown · all data is local to this session
          </p>
        </div>
        <div className="page__actions">
          <button
            type="button"
            className="btn btn--primary"
            onClick={() => void handleImport()}
            disabled={importing}
          >
            <UploadIcon size={15} />
            {importing ? 'Reading…' : 'Import PDF'}
          </button>
        </div>
      </div>

      <div className="page__body">
        {notice !== null ? <div className="library-notice">{notice}</div> : null}

        <div className="library-toolbar">
          <div className="chip-row" role="group" aria-label="Filter sources">
            {FILTERS.map((item) => (
              <button
                key={item.id}
                type="button"
                className={filter === item.id ? 'chip chip--active' : 'chip'}
                aria-pressed={filter === item.id}
                onClick={() => setFilter(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>

          <form className="doi-form" onSubmit={handleAddByDoi}>
            <input
              className="input"
              value={doi}
              onChange={(event) => setDoi(event.target.value)}
              placeholder="Add by DOI / arXiv"
              aria-label="Add by DOI or arXiv identifier"
            />
            <button type="submit" className="btn" disabled={doi.trim().length === 0}>
              <PlusIcon size={14} />
              Add
            </button>
          </form>
        </div>

        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th style={{ width: '38%' }}>Title</th>
                <th style={{ width: '17%' }}>Authors</th>
                <th style={{ width: '7%' }}>Year</th>
                <th style={{ width: '17%' }}>Venue</th>
                <th style={{ width: '9%' }}>Status</th>
                <th style={{ width: '12%' }}>Tags</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((source) => (
                <tr key={source.id}>
                  <td className="table__title-cell">
                    <Link className="source-title" to={`/reader/${source.id}`}>
                      {source.title}
                    </Link>
                    <span className="source-kind">{source.kind}</span>
                  </td>
                  <td>
                    <div className="source-authors truncate" title={source.authors.join(', ')}>
                      {authorLine(source.authors)}
                    </div>
                  </td>
                  <td className="cell-num">{source.year ?? '—'}</td>
                  <td>
                    <div className="truncate" title={source.venue}>
                      {source.venue}
                    </div>
                  </td>
                  <td>
                    <StatusChip status={source.status} />
                  </td>
                  <td>
                    <div className="tag-row">
                      {source.tags.slice(0, 3).map((tag) => (
                        <span className="tag" key={tag}>
                          {tag}
                        </span>
                      ))}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {visible.length === 0 ? (
            <div className="empty">No sources match this filter yet.</div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
