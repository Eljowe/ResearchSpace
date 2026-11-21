import { useId, type ChangeEvent, type ReactNode } from 'react';
import { UploadIcon } from '../../components/Icons';
import { MAX_READER_SCALE, MIN_READER_SCALE } from '../../lib/readerViewport';

export interface PdfToolbarProps {
  page: number;
  pageCount: number;
  scale: number;
  /** Disables zoom and fit controls when no document is loaded. */
  disabled?: boolean;
  status?: ReactNode;
  onOpenFile?: (file: File) => void;
  onFitWidth?: () => void;
  onFitPage?: () => void;
  onZoomIn?: () => void;
  onZoomOut?: () => void;
}

/**
 * Document toolbar: page indicator, 50-400% zoom, fit width/page and the local
 * PDF picker. The extraction status line sits at the end and is a live region.
 */
export function PdfToolbar({
  page,
  pageCount,
  scale,
  disabled = false,
  status,
  onOpenFile,
  onFitWidth,
  onFitPage,
  onZoomIn,
  onZoomOut,
}: PdfToolbarProps) {
  const fileInputId = useId();
  const zoomPercent = Math.round(scale * 100);
  const pageLabel = pageCount > 0 ? `${page} / ${pageCount}` : '— / —';

  const handleFile = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file !== undefined && onOpenFile !== undefined) onOpenFile(file);
  };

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

      {status !== undefined ? (
        <span className="pdf-toolbar__status" role="status">
          {status}
        </span>
      ) : null}

      {onOpenFile !== undefined ? (
        <label className="btn btn--ghost btn--sm pdf-toolbar__open" htmlFor={fileInputId}>
          <UploadIcon size={13} />
          Open PDF
          <input
            id={fileInputId}
            className="pdf-toolbar__file"
            type="file"
            accept="application/pdf,.pdf"
            onChange={handleFile}
          />
        </label>
      ) : null}
    </div>
  );
}
