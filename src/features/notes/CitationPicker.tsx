/**
 * Citation picker (TASKS M3-04).
 *
 * A non-modal combobox/listbox over the library. The parent owns the note body
 * and caret; this component only decides which key is inserted and with which
 * locator. Duplicate insert is routed through an inline confirmation rather
 * than silently adding the same key twice. `Esc` returns control to the editor.
 */

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { searchSources, wouldDuplicate, type CitationSource } from './citationPickerModel';

export interface CitationPickerProps {
  sources: readonly CitationSource[];
  /** Current note body, used for duplicate detection. */
  body: string;
  onInsert: (key: string, locator: string | null) => void;
  onClose: () => void;
}

/** First author family name plus `et al.` when the paper has co-authors. */
function shortAuthors(authors: readonly string[]): string {
  const first = authors[0]?.trim();
  if (first === undefined || first.length === 0) return 'Unknown author';
  const family =
    first
      .split(/\s+/)
      .filter((part) => part.length > 0)
      .at(-1) ?? first;
  return authors.length > 1 ? `${family} et al.` : family;
}

export function CitationPicker({ sources, body, onInsert, onClose }: CitationPickerProps) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [locator, setLocator] = useState('');
  const [pendingDuplicate, setPendingDuplicate] = useState<string | null>(null);

  const inputRef = useRef<HTMLInputElement>(null);
  const baseId = useId();
  const inputId = `citation-search-${baseId}`;
  const listId = `citation-results-${baseId}`;
  const locatorId = `citation-locator-${baseId}`;

  const results = useMemo(() => searchSources(sources, query), [sources, query]);
  const active = results.length === 0 ? -1 : Math.min(activeIndex, results.length - 1);
  const activeOptionId = active >= 0 ? `${listId}-option-${active}` : undefined;

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const updateQuery = (value: string): void => {
    setQuery(value);
    setActiveIndex(0);
    setPendingDuplicate(null);
  };

  const move = (delta: number): void => {
    if (results.length === 0) return;
    setActiveIndex((current) => {
      const base = current < 0 ? 0 : current;
      return (base + delta + results.length) % results.length;
    });
  };

  const confirmInsert = (key: string): void => {
    onInsert(key, locator);
    setPendingDuplicate(null);
  };

  const requestInsert = (source: CitationSource): void => {
    if (wouldDuplicate(body, source.citeKey)) {
      setPendingDuplicate(source.citeKey);
      return;
    }
    setPendingDuplicate(null);
    onInsert(source.citeKey, locator);
  };

  const submitActive = (): void => {
    if (pendingDuplicate !== null) {
      confirmInsert(pendingDuplicate);
      return;
    }
    const source = results[active];
    if (source !== undefined) requestInsert(source);
  };

  const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        move(1);
        break;
      case 'ArrowUp':
        event.preventDefault();
        move(-1);
        break;
      case 'Enter':
        event.preventDefault();
        submitActive();
        break;
      case 'Escape':
        event.preventDefault();
        if (pendingDuplicate !== null) setPendingDuplicate(null);
        else onClose();
        break;
      default:
        break;
    }
  };

  const onLocatorKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter') {
      event.preventDefault();
      submitActive();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      if (pendingDuplicate !== null) setPendingDuplicate(null);
      else onClose();
    }
  };

  return (
    <div className="citation-picker" role="dialog" aria-label="Insert a citation">
      <div className="citation-picker__search">
        <label className="notes__label" htmlFor={inputId}>
          Search sources to cite
        </label>
        <input
          id={inputId}
          ref={inputRef}
          className="input citation-picker__input"
          role="combobox"
          aria-expanded={true}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={activeOptionId}
          placeholder="Search title, author, year, or key"
          autoComplete="off"
          value={query}
          onChange={(event) => updateQuery(event.target.value)}
          onKeyDown={onSearchKeyDown}
        />
      </div>

      <ul
        id={listId}
        className="citation-picker__list"
        role="listbox"
        aria-label="Citation sources"
      >
        {results.map((source, index) => (
          <li
            key={source.id}
            id={`${listId}-option-${index}`}
            role="option"
            aria-selected={index === active}
            className={
              index === active
                ? 'citation-picker__option citation-picker__option--active'
                : 'citation-picker__option'
            }
            onMouseDown={(event) => event.preventDefault()}
            onMouseEnter={() => setActiveIndex(index)}
            onClick={() => requestInsert(source)}
          >
            <span className="citation-picker__title">{source.title}</span>
            <span className="citation-picker__meta">
              <span>{shortAuthors(source.authors)}</span>
              <span aria-hidden="true">·</span>
              <span>{source.year ?? 'n.d.'}</span>
              <span className="citation-picker__key">{source.citeKey}</span>
            </span>
          </li>
        ))}
      </ul>

      {results.length === 0 ? (
        <p className="citation-picker__empty">No sources match “{query}”.</p>
      ) : null}

      <div className="citation-picker__locator">
        <label htmlFor={locatorId}>Locator (optional)</label>
        <input
          id={locatorId}
          className="input"
          value={locator}
          placeholder="p. 12"
          autoComplete="off"
          onChange={(event) => setLocator(event.target.value)}
          onKeyDown={onLocatorKeyDown}
        />
      </div>

      {pendingDuplicate !== null ? (
        <div className="citation-picker__duplicate" role="alert">
          <span>
            <code>{pendingDuplicate}</code> is already cited - insert again?
          </span>
          <button
            type="button"
            className="btn btn--sm"
            onClick={() => confirmInsert(pendingDuplicate)}
          >
            Insert again
          </button>
          <button
            type="button"
            className="btn btn--sm btn--ghost"
            onClick={() => setPendingDuplicate(null)}
          >
            Cancel
          </button>
        </div>
      ) : null}

      <p className="citation-picker__hint">
        Up/Down to move, Enter to insert, Esc to close. Ctrl+Shift+C reopens this picker.
      </p>
    </div>
  );
}
