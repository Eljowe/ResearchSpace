/**
 * Non-modal quote peek (UX section 6, task brief M2-08..M2-10).
 *
 * It is a sibling of the claim button, positioned with `peekPlacement`, and
 * carries the quote, page, resolver method and the two actions: jump to the
 * passage and copy the quote. `Esc` closes it from the capture phase so the
 * reader's global `Esc` (return from a jump) does not also fire.
 */

import { useEffect, useState } from 'react';
import { methodLabel, type PeekQuote } from './briefPaneModel';
import type { PeekSide } from './quotePeekModel';

export interface QuotePeekProps {
  quotes: readonly PeekQuote[];
  side: PeekSide;
  /** Viewport coordinates from `peekPlacement`. */
  top: number;
  left: number;
  width: number;
  onJump: () => void;
  onClose: () => void;
}

type CopyState = 'idle' | 'copied' | 'failed';

export function QuotePeek({ quotes, side, top, left, width, onJump, onClose }: QuotePeekProps) {
  const [index, setIndex] = useState(0);
  const [copyState, setCopyState] = useState<CopyState>('idle');

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onClose]);

  const current = quotes[Math.min(index, quotes.length - 1)];
  if (current === undefined) return null;

  const handleCopy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(current.text);
      setCopyState('copied');
    } catch {
      setCopyState('failed');
    }
  };

  const cycle = (): void => {
    setIndex((previous) => (previous + 1) % quotes.length);
    setCopyState('idle');
  };

  return (
    <div
      className={`quote-peek quote-peek--${side}`}
      role="dialog"
      aria-label="Quote preview"
      style={{ top, left, width }}
    >
      <blockquote className="quote-peek__quote">“{current.text}”</blockquote>

      <div className="quote-peek__meta">
        <span className={`quote-peek__method quote-peek__method--${current.method}`}>
          {methodLabel(current.method, current.confidence)}
        </span>
        {current.page === null ? (
          <span className="quote-peek__page">not in this PDF</span>
        ) : (
          <span className="quote-peek__page mono">p. {current.page}</span>
        )}
        {quotes.length > 1 ? (
          <span className="quote-peek__count mono">
            {index + 1} / {quotes.length}
          </span>
        ) : null}
      </div>

      {current.page === null ? (
        <p className="quote-peek__note">
          Quote not found in the current PDF. Locate it manually or regenerate this section.
        </p>
      ) : null}

      <div className="quote-peek__actions">
        {current.page === null ? null : (
          <button type="button" className="btn btn--sm" onClick={onJump}>
            Jump to page {current.page}
          </button>
        )}
        <button type="button" className="btn btn--ghost btn--sm" onClick={() => void handleCopy()}>
          {copyState === 'copied' ? 'Copied' : 'Copy quote'}
        </button>
        {quotes.length > 1 ? (
          <button type="button" className="btn btn--ghost btn--sm" onClick={cycle}>
            +{quotes.length - 1} more
          </button>
        ) : null}
        <span className="quote-peek__hint">Esc to dismiss</span>
      </div>

      {copyState === 'failed' ? (
        <p className="quote-peek__status" role="status">
          Could not copy to the clipboard. Select the quote text instead.
        </p>
      ) : null}
    </div>
  );
}
