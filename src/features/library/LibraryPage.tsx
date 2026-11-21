import { useCallback, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { StatusChip } from '../../components/StatusChip';
import { PlusIcon } from '../../components/Icons';
import { repository } from '../../db/memory';
import type { Source } from '../../lib/db/types';
import type { CslItem, CslName } from '../../lib/csl/types';
import { metadataComplete } from '../../lib/csl/derive';
import type { ImportResult, SourceMetadata } from '../../services/contracts';
import { ExportDialog } from '../export/ExportDialog';
import Collections, { type CollectionFilter } from './Collections';
import ImportButton from './ImportButton';
import MetadataForm from './MetadataForm';
import TagEditor from './TagEditor';
import { distinctTags, filterByTag } from './tagModel';
import { filterByMembership } from './collectionsModel';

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

/** Splits a display name back into CSL parts for the form's initial state. */
function displayNameToCsl(name: string): CslName {
  const trimmed = name.trim();
  const comma = trimmed.lastIndexOf(',');
  if (comma > 0) {
    const family = trimmed.slice(0, comma).trim();
    const given = trimmed.slice(comma + 1).trim();
    return given.length > 0 ? { family, given } : { family };
  }

  const parts = trimmed.split(/\s+/).filter((part) => part.length > 0);
  if (parts.length >= 2) {
    const family = parts[parts.length - 1] ?? trimmed;
    return { family, given: parts.slice(0, -1).join(' ') };
  }
  return { literal: trimmed };
}

/** The seed rows carry display fields; the form edits a CSL record. */
function cslFromSource(source: Source): CslItem {
  const csl: CslItem = {
    id: source.id,
    type: 'other',
    title: source.title,
  };

  const authors = source.authors.map(displayNameToCsl);
  if (authors.length > 0) {
    csl.author = authors;
  }
  if (source.year !== null) {
    csl.issued = { 'date-parts': [[source.year]] };
  }
  if (source.venue.trim().length > 0) {
    csl['container-title'] = source.venue;
  }

  return csl;
}

export default function Library() {
  const [sources, setSources] = useState<Source[]>(() => repository.listSources());
  const [filter, setFilter] = useState<FilterId>('all');
  const [doi, setDoi] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const exportTrigger = useRef<HTMLButtonElement>(null);

  // Tags are saved through `services/tags`; the overlay keeps the rows in step
  // with the last save without rewriting the shared in-memory repository.
  const [tagOverlay, setTagOverlay] = useState<Record<string, string[]>>({});
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  const [collectionFilter, setCollectionFilter] = useState<CollectionFilter>({
    collectionId: null,
    sourceIds: null,
  });

  const tagsFor = useCallback(
    (source: Source): readonly string[] => tagOverlay[source.id] ?? source.tags,
    [tagOverlay],
  );

  const visible = useMemo(() => {
    const byStatus = sources.filter((source) => matchesFilter(source, filter));
    const inCollection = filterByMembership(byStatus, collectionFilter.sourceIds);
    return filterByTag(inCollection, tagFilter, tagsFor);
  }, [sources, filter, collectionFilter, tagFilter, tagsFor]);

  const availableTags = useMemo(() => distinctTags(sources, tagsFor), [sources, tagsFor]);

  // Keep an active filter on screen even when its last paper lost the tag, so
  // the row never becomes an invisible filter the user cannot clear.
  const tagChips = useMemo(() => {
    if (tagFilter === null || availableTags.includes(tagFilter)) return availableTags;
    return [...availableTags, tagFilter];
  }, [availableTags, tagFilter]);

  const handleCollectionFilter = useCallback((next: CollectionFilter): void => {
    setCollectionFilter(next);
  }, []);

  const handleTagsSaved = useCallback((sourceId: string, tags: string[]): void => {
    setTagOverlay((previous) => ({ ...previous, [sourceId]: tags }));
  }, []);

  // Notes feed the cited-only scope; they are read fresh whenever the library
  // refreshes because the browser repository is the same store both screens use.
  const notes = useMemo(() => repository.listNotes(), [sources]);

  const selected = sources.find((source) => source.id === selectedId);
  const selectedCsl = selected === undefined ? null : cslFromSource(selected);

  const refresh = (message: string | null): void => {
    setSources(repository.listSources());
    setNotice(message);
  };

  const handleImported = (result: ImportResult): void => {
    if (repository.getSource(result.sourceId) === undefined) {
      repository.addSource({
        id: result.sourceId,
        title: result.status === 'duplicate' ? 'Existing PDF' : 'Imported PDF',
        authors: [],
        year: null,
        venue: result.status === 'duplicate' ? 'Already in library' : 'Local PDF',
        status: 'queued',
        tags: ['pdf'],
        kind: 'pdf',
        addedAt: new Date().toISOString(),
        progress: 0,
      });
    }
    refresh(
      result.status === 'duplicate' ? 'That PDF is already in the library.' : 'PDF imported.',
    );
  };

  const handleSaved = (source: SourceMetadata): void => {
    repository.updateSource(source.id, {
      title: source.title.length > 0 ? source.title : 'Untitled',
      authors: source.authors.length > 0 ? source.authors.split('; ') : [],
      year: source.year,
      venue: source.container ?? 'Unknown venue',
    });
    refresh(
      source.metadataIncomplete
        ? 'Metadata saved. Some required fields are still missing.'
        : 'Metadata saved.',
    );
  };

  const closeExport = (): void => {
    setExportOpen(false);
    exportTrigger.current?.focus();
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
            ref={exportTrigger}
            type="button"
            className="btn"
            onClick={() => setExportOpen(true)}
          >
            Export
          </button>
          <ImportButton onImported={handleImported} />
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

          {availableTags.length > 0 || tagFilter !== null ? (
            <div className="chip-row" role="group" aria-label="Filter by tag">
              <span className="field__hint">Tags</span>
              {tagChips.map((tag) => (
                <button
                  key={tag}
                  type="button"
                  className={tagFilter === tag ? 'chip chip--active' : 'chip'}
                  aria-pressed={tagFilter === tag}
                  onClick={() => setTagFilter(tagFilter === tag ? null : tag)}
                >
                  {tag}
                </button>
              ))}
              {tagFilter === null ? null : (
                <button type="button" className="chip" onClick={() => setTagFilter(null)}>
                  Clear
                </button>
              )}
            </div>
          ) : null}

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

        <div style={{ display: 'flex', gap: 16, alignItems: 'flex-start', flexWrap: 'wrap' }}>
          <div className="card" style={{ flex: '0 1 230px', minWidth: 200, padding: 12 }}>
            <Collections totalSources={sources.length} onFilterChange={handleCollectionFilter} />
          </div>

          <div style={{ flex: '1 1 560px', minWidth: 0 }}>
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th style={{ width: '34%' }}>Title</th>
                    <th style={{ width: '15%' }}>Authors</th>
                    <th style={{ width: '6%' }}>Year</th>
                    <th style={{ width: '15%' }}>Venue</th>
                    <th style={{ width: '8%' }}>Status</th>
                    <th style={{ width: '10%' }}>Tags</th>
                    <th style={{ width: '12%' }}>Metadata</th>
                  </tr>
                </thead>
                <tbody>
                  {visible.map((source) => (
                    <tr
                      key={source.id}
                      style={
                        selectedId === source.id ? { background: 'var(--panel-2)' } : undefined
                      }
                    >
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
                          {tagsFor(source)
                            .slice(0, 3)
                            .map((tag) => (
                              <span className="tag" key={tag}>
                                {tag}
                              </span>
                            ))}
                        </div>
                      </td>
                      <td>
                        <button
                          type="button"
                          className="btn btn--sm"
                          aria-pressed={selectedId === source.id}
                          onClick={() => setSelectedId(source.id)}
                        >
                          {selectedId === source.id ? 'Editing' : 'Edit metadata'}
                        </button>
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

          <aside
            aria-label="Metadata inspector"
            style={{ flex: '0 1 340px', width: 340, maxWidth: '100%' }}
          >
            {selected === undefined || selectedCsl === null ? (
              <div className="card" style={{ padding: 16 }}>
                <p className="eyebrow">Inspector</p>
                <p className="field__hint">
                  Select a paper&apos;s metadata button to inspect and edit it.
                </p>
              </div>
            ) : (
              <div className="card" style={{ padding: 16, display: 'grid', gap: 14 }}>
                <div>
                  <p className="eyebrow">Inspector</p>
                  <p style={{ margin: '4px 0', fontWeight: 600 }}>{selected.title}</p>
                  <dl
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'auto 1fr',
                      gap: '4px 10px',
                      margin: 0,
                      fontSize: 12,
                    }}
                  >
                    <dt className="field__label">Authors</dt>
                    <dd style={{ margin: 0 }}>{authorLine(selected.authors)}</dd>
                    <dt className="field__label">Year</dt>
                    <dd style={{ margin: 0 }}>{selected.year ?? '—'}</dd>
                    <dt className="field__label">Status</dt>
                    <dd style={{ margin: 0 }}>
                      <StatusChip status={selected.status} />
                    </dd>
                  </dl>
                </div>

                <MetadataForm
                  key={selected.id}
                  sourceId={selected.id}
                  initialCsl={selectedCsl}
                  metadataIncomplete={!metadataComplete(selectedCsl)}
                  onSaved={handleSaved}
                />

                <div style={{ borderTop: '1px solid var(--line)', paddingTop: 12 }}>
                  <TagEditor
                    key={`tags-${selected.id}`}
                    sourceId={selected.id}
                    initialTags={tagsFor(selected)}
                    onSaved={handleTagsSaved}
                  />
                </div>
              </div>
            )}
          </aside>
        </div>
      </div>

      {exportOpen ? (
        <ExportDialog
          sources={sources}
          notes={notes}
          selectedIds={selectedId === null ? [] : [selectedId]}
          onClose={closeExport}
        />
      ) : null}
    </div>
  );
}
