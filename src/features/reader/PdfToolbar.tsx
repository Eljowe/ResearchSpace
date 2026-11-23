import { useEffect, useId, useRef, type ChangeEvent, type ReactNode } from 'react';
import { UploadIcon } from '../../components/Icons';
import { MAX_READER_SCALE, MIN_READER_SCALE } from '../../lib/readerViewport';
import { findStatusLabel } from './findModel';
import './find-bar.css';

/** Find bar state the toolbar renders; the reader owns the search itself. */
export interface PdfFindBarProps {
  open: boolean;
  query: string;
  /** Zero-based index of the current match; -1 when there is none. */
  activeIndex: number;
  total: number;
  onOpen: () => void;
  onClose: () => void;
  onQueryChange: (query: string) => void;
  onNext: () => void;
  onPrevious: () => void;
}

export interface PdfToolbarProps {
  page: number;
  pageCount: number;
  scale: number;
  /** Disables zoom and fit controls when no document is loaded. */
  disabled?: boolean;
  /** The extraction status line; its full text also rides on the `title`. */
  status?: string;
  find?: PdfFindBarProps | undefined;
  onOpenFile?: (file: File) => void;
  onFitWidth?: () => void;
  onFitPage?: () => void;
  onZoomIn?: () => void;
  onZoomOut?: () => void;
}

/**
 * Compact in-document search row: query, live match count, Previous/Next and
 * Close. It mounts only while open, so its effect focuses the input exactly
 * when the bar appears. Enter cycles forward, Shift+Enter back, Escape closes.
 */
function FindBar({ find }: { find: PdfFindBarProps }): ReactNode {
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const label = findStatusLabel(find.activeIndex, find.total);
  const showLabel = find.query.trim().length > 0;

  return (
    <div className="pdf-find" role="search" aria-label="Find in document">
      <input
        ref={inputRef}
        type="search"
        role="searchbox"
        className="pdf-find__input"
        aria-label="Find in document"
        placeholder="Find in document"
        autoComplete="off"
        spellCheck={false}
        value={find.query}
        onChange={(event) => find.onQueryChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            if (event.shiftKey) find.onPrevious();
            else find.onNext();
          } else if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            find.onClose();
          }
        }}
      />
      <span className="pdf-find__count" role="status" aria-live="polite">
        {showLabel ? label : ''}
      </span>
      <button
        type="button"
        className="btn btn--ghost btn--sm pdf-find__icon"
        title="Previous match (Shift+Enter)"
        aria-label="Previous match"
        onClick={find.onPrevious}
      >
        ↑
      </button>
      <button
        type="button"
        className="btn btn--ghost btn--sm pdf-find__icon"
        title="Next match (Enter)"
        aria-label="Next match"
        onClick={find.onNext}
      >
        ↓
      </button>
      <button
        type="button"
        className="btn btn--ghost btn--sm pdf-find__icon"
        title="Close find (Esc)"
        aria-label="Close find"
        onClick={find.onClose}
      >
        ×
      </button>
    </div>
  );
}

/**
 * The local PDF picker: one label wraps the file input, so the visible control
 * is the single focus stop and its ring is painted by `:focus-within`. The
 * toolbar and the reader's failure state share it, so a re-import never grows a
 * second mechanism.
 */
export function PdfOpenFileButton({
  onOpenFile,
  label = 'Open PDF',
}: {
  onOpenFile: (file: File) => void;
  label?: string;
}): ReactNode {
  const fileInputId = useId();

  const handleFile = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file !== undefined) onOpenFile(file);
  };

  return (
    <label className="btn btn--ghost btn--sm pdf-toolbar__open" htmlFor={fileInputId}>
      <UploadIcon size={13} />
      {label}
      <input
        id={fileInputId}
        className="pdf-toolbar__file"
        type="file"
        accept="application/pdf,.pdf"
        onChange={handleFile}
      />
    </label>
  );
}

/**
 * Document toolbar: page indicator, 50-400% zoom, fit width/page, in-document
 * find and the local PDF picker. The extraction status line sits at the end and
 * is a live region.
 */
export function PdfToolbar({
  page,
  pageCount,
  scale,
  disabled = false,
  status,
  find,
  onOpenFile,
  onFitWidth,
  onFitPage,
  onZoomIn,
  onZoomOut,
}: PdfToolbarProps) {
  const zoomPercent = Math.round(scale * 100);
  const pageLabel = pageCount > 0 ? `${page} / ${pageCount}` : '— / —';

  return (
    <div className="pdf-toolbar" role="toolbar" aria-label="Document">
      <span className="mono pdf-toolbar__page" aria-label={`Page ${page} of ${pageCount}`}>
        {pageLabel}
      </span>

      <span className="toolbar__sep" aria-hidden="true" />

      <div className="toolbar-group" aria-label="Zoom">
        <button
          type="button"
          className="btn btn--ghost btn--sm pdf-toolbar__icon"
          title="Zoom out"
          aria-label="Zoom out"
          disabled={disabled || scale <= MIN_READER_SCALE}
          onClick={onZoomOut}
        >
          −
        </button>
        <span className="mono pdf-toolbar__zoom" aria-live="polite">
          {zoomPercent}%
        </span>
        <button
          type="button"
          className="btn btn--ghost btn--sm pdf-toolbar__icon"
          title="Zoom in"
          aria-label="Zoom in"
          disabled={disabled || scale >= MAX_READER_SCALE}
          onClick={onZoomIn}
        >
          +
        </button>
      </div>

      <span className="toolbar__sep" aria-hidden="true" />

      <div className="toolbar-group" aria-label="Fit">
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          title="Fit page width"
          disabled={disabled}
          onClick={onFitWidth}
        >
          Fit width
        </button>
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          title="Fit whole page (0)"
          disabled={disabled}
          onClick={onFitPage}
        >
          Fit page
        </button>
      </div>

      <span className="toolbar__spacer" />

      {find === undefined ? null : find.open ? (
        <FindBar find={find} />
      ) : (
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          title="Find in document (Ctrl+F)"
          onClick={find.onOpen}
        >
          Find
        </button>
      )}

      {onOpenFile !== undefined ? <PdfOpenFileButton onOpenFile={onOpenFile} /> : null}

      {status !== undefined ? (
        /*
         * The status sits last so it shares whatever row `Open PDF` lands on:
         * a zero basis always fits, so a wrapped button never comes up alone
         * and the status takes the row's leftover width. The title keeps every
         * word of the text the row may ellipsize.
         */
        <span className="pdf-toolbar__status" role="status" title={status}>
          {status}
        </span>
      ) : null}
    </div>
  );
}
