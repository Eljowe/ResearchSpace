import { useMemo, useState } from 'react';
import { PlusIcon } from '../../components/Icons';
import { repository } from '../../db/memory';
import type { Note, Source } from '../../lib/db/types';
import { citeKey } from '../../lib/csl/citeKey';
import type { CslItem } from '../../lib/csl/types';

function citationKeyFor(source: Source): string {
  const author = source.authors[0] ?? 'Unknown';
  const parts = author.split(' ').filter((part) => part.length > 0);
  const family = parts[parts.length - 1] ?? author;
  const given = parts.slice(0, -1).join(' ');

  const entry: CslItem = {
    type: 'article-journal',
    title: source.title,
    author: [{ family, given }],
    'container-title': source.venue,
  };
  if (source.year !== null) entry.issued = { year: source.year };

  return citeKey(entry);
}

function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

export default function Notes() {
  const initial = useMemo(() => repository.listNotes(), []);
  const sources = useMemo(() => repository.listSources(), []);
  const [notes, setNotes] = useState<Note[]>(initial);
  const [activeId, setActiveId] = useState<string | null>(initial[0]?.id ?? null);
  const [title, setTitle] = useState(initial[0]?.title ?? '');
  const [body, setBody] = useState(initial[0]?.body ?? '');
  const [sourceIds, setSourceIds] = useState<string[]>(initial[0]?.sourceIds ?? []);
  const [savedAt, setSavedAt] = useState<string | null>(null);

  const active = notes.find((note) => note.id === activeId) ?? null;
  const dirty =
    active !== null &&
    (title !== active.title ||
      body !== active.body ||
      sourceIds.join('|') !== active.sourceIds.join('|'));

  const selectNote = (note: Note): void => {
    setActiveId(note.id);
    setTitle(note.title);
    setBody(note.body);
    setSourceIds(note.sourceIds);
    setSavedAt(null);
  };

  const createNote = (): void => {
    const note: Note = {
      id: `note-${Math.random().toString(36).slice(2, 9)}`,
      title: 'Untitled note',
      body: '',
      sourceIds: [],
      tags: ['draft'],
      updatedAt: new Date().toISOString(),
    };
    repository.saveNote(note);
    setNotes(repository.listNotes());
    selectNote(note);
  };

  const save = (): void => {
    if (active === null) return;
    const updated: Note = {
      ...active,
      title: title.trim().length === 0 ? 'Untitled note' : title.trim(),
      body,
      sourceIds,
      updatedAt: new Date().toISOString(),
    };
    repository.saveNote(updated);
    setNotes(repository.listNotes());
    setTitle(updated.title);
    setSavedAt(new Date().toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }));
  };

  const insertCitation = (source: Source): void => {
    const key = citationKeyFor(source);
    setBody((previous) => {
      const spacer = previous.length === 0 || /\s$/.test(previous) ? '' : ' ';
      return `${previous}${spacer}[@${key}]`;
    });
    setSourceIds((previous) =>
      previous.includes(source.id) ? previous : [...previous, source.id],
    );
    setSavedAt(null);
  };

  const cited = sources.filter((source) => sourceIds.includes(source.id));

  return (
    <div className="notes">
      <aside className="notes__list" aria-label="Note list">
        <div className="notes__list-head">
          <div>
            <p className="eyebrow">Notes</p>
            <p className="page__sub">{notes.length} notes</p>
          </div>
          <button type="button" className="btn btn--sm" onClick={createNote}>
            <PlusIcon size={13} />
            New
          </button>
        </div>

        <div className="notes__list-scroll">
          {notes.map((note) => (
            <button
              key={note.id}
              type="button"
              className={note.id === activeId ? 'note-item note-item--active' : 'note-item'}
              aria-pressed={note.id === activeId}
              onClick={() => selectNote(note)}
            >
              <div className="note-item__title">{note.title}</div>
              <div className="note-item__meta">
                <span>{formatDate(note.updatedAt)}</span>
                <span aria-hidden="true">·</span>
                <span>
                  {note.sourceIds.length} {note.sourceIds.length === 1 ? 'source' : 'sources'}
                </span>
                {note.tags.slice(0, 1).map((tag) => (
                  <span className="tag" key={tag}>
                    {tag}
                  </span>
                ))}
              </div>
            </button>
          ))}
        </div>
      </aside>

      <section className="notes__editor" aria-label="Note editor">
        {active === null ? (
          <div className="empty">
            <p>No note selected.</p>
            <button type="button" className="btn btn--sm" onClick={createNote}>
              <PlusIcon size={13} />
              New note
            </button>
          </div>
        ) : (
          <>
            <div className="notes__editor-head">
              <p className="eyebrow">Note</p>
              <span className="notes__save-state">
                {dirty ? 'Unsaved changes' : savedAt !== null ? `Saved at ${savedAt}` : 'Saved'}
              </span>
            </div>

            <input
              className="notes__title-input"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              aria-label="Note title"
              placeholder="Note title"
            />

            <div className="citation-bar">
              <span className="eyebrow">Insert citation</span>
              {sources.slice(0, 4).map((source) => (
                <button
                  key={source.id}
                  type="button"
                  className="citation-chip"
                  title={`Insert ${citationKeyFor(source)} — ${source.title}`}
                  onClick={() => insertCitation(source)}
                >
                  {citationKeyFor(source)}
                </button>
              ))}
            </div>

            <textarea
              className="notes__textarea"
              value={body}
              onChange={(event) => setBody(event.target.value)}
              aria-label="Note body"
              placeholder="Write, link claims, and cite sources with [@key]."
              spellCheck
            />

            <div className="notes__footer">
              <button type="button" className="btn btn--primary" onClick={save} disabled={!dirty}>
                Save note
              </button>
              <span className="notes__save-state">
                Markdown-style citations, e.g. [@okafor2024sparse]
              </span>
            </div>

            {cited.length > 0 ? (
              <div className="notes__source-tags">
                <span className="eyebrow">Cited</span>
                {cited.map((source) => (
                  <span className="tag" key={source.id} title={source.title}>
                    {citationKeyFor(source)}
                  </span>
                ))}
              </div>
            ) : null}
          </>
        )}
      </section>
    </div>
  );
}
