/**
 * One claim in the brief pane (UX 5.2, 6, 18).
 *
 * The row is a button so the keyboard reaches it; the hover peek is a sibling
 * popover, because interactive content cannot live inside a button. Timing and
 * placement come from `quotePeekModel`, quote-to-anchor pairing from
 * `briefPaneModel`.
 */

import { useCallback, useEffect, useId, useMemo, useRef, useState, type FocusEvent } from 'react';
import { claimGrounding, type ClaimAnchor } from '../../lib/brief/coverage';
import type { Claim } from '../../lib/brief/schema';
import { peekQuotesFor } from './briefPaneModel';
import {
  PEEK_DELAY_MS,
  PEEK_GRACE_MS,
  peekPlacement,
  shouldShowPeek,
  type PeekSide,
} from './quotePeekModel';
import { QuotePeek } from './QuotePeek';

const PEEK_MARGIN = 8;

export interface ClaimRowProps {
  claim: Claim;
  /** 1-based position across the whole brief. */
  number: number;
  /** Anchors belonging to this claim, in quote order. */
  anchors: readonly ClaimAnchor[];
  active: boolean;
  onActivate: (claimId: string) => void;
}

interface OpenPeek {
  side: PeekSide;
  top: number;
  left: number;
  width: number;
}

const GROUNDING_LABEL = {
  exact: 'exact',
  fuzzy: 'fuzzy',
  unresolved: 'not found',
} as const;

export function ClaimRow({ claim, number, anchors, active, onActivate }: ClaimRowProps) {
  const rowRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const hoverTimer = useRef<number | undefined>(undefined);
  const closeTimer = useRef<number | undefined>(undefined);
  const dismissed = useRef(false);
  const descriptionId = useId();
  const [peek, setPeek] = useState<OpenPeek | null>(null);

  const quotes = useMemo(() => peekQuotesFor(claim, anchors), [anchors, claim]);
  const grounding = claimGrounding(claim.quotes.length, anchors);

  const clearTimers = useCallback(() => {
    if (hoverTimer.current !== undefined) {
      window.clearTimeout(hoverTimer.current);
      hoverTimer.current = undefined;
    }
    if (closeTimer.current !== undefined) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = undefined;
    }
  }, []);

  useEffect(() => clearTimers, [clearTimers]);

  const openPeek = useCallback(() => {
    const button = buttonRef.current;
    const row = rowRef.current;
    if (button === null || row === null) return;

    const pane = row.closest('.brief__scroll');
    const paneRect = pane === null ? null : pane.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    const placement = peekPlacement({
      anchorRect: rowRect,
      claimRowRect: rowRect,
      paneWidth: paneRect?.width ?? rowRect.width,
      margin: PEEK_MARGIN,
      ...(paneRect === null ? {} : { paneHeight: paneRect.height }),
    });

    const left = paneRect?.left ?? rowRect.left;
    const width = Math.min(
      360,
      Math.max(220, (paneRect?.width ?? rowRect.width) - PEEK_MARGIN * 2),
    );
    setPeek({
      side: placement.side,
      top: placement.top,
      left: left + PEEK_MARGIN,
      width,
    });
  }, []);

  const handlePointerEnter = (): void => {
    dismissed.current = false;
    if (closeTimer.current !== undefined) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = undefined;
    }
    if (hoverTimer.current !== undefined) window.clearTimeout(hoverTimer.current);
    hoverTimer.current = window.setTimeout(() => {
      hoverTimer.current = undefined;
      if (shouldShowPeek(PEEK_DELAY_MS, dismissed.current)) openPeek();
    }, PEEK_DELAY_MS);
  };

  const handlePointerLeave = (): void => {
    if (hoverTimer.current !== undefined) {
      window.clearTimeout(hoverTimer.current);
      hoverTimer.current = undefined;
    }
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = undefined;
      setPeek(null);
    }, PEEK_GRACE_MS);
  };

  const closePeek = useCallback((restoreFocus: boolean) => {
    dismissed.current = true;
    setPeek(null);
    if (restoreFocus) buttonRef.current?.focus();
  }, []);

  const handleFocus = (): void => {
    clearTimers();
    dismissed.current = false;
    openPeek();
  };

  const handleBlur = (event: FocusEvent<HTMLDivElement>): void => {
    const next = event.relatedTarget;
    if (next instanceof Node && event.currentTarget.contains(next)) return;
    if (hoverTimer.current !== undefined) window.clearTimeout(hoverTimer.current);
    setPeek(null);
  };

  const handleActivate = (): void => {
    clearTimers();
    setPeek(null);
    onActivate(claim.id);
  };

  return (
    <div
      ref={rowRef}
      className="claim-row"
      data-claim-row={claim.id}
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      onFocus={handleFocus}
      onBlur={handleBlur}
    >
      <button
        ref={buttonRef}
        type="button"
        className={[
          'claim',
          active ? 'claim--active' : '',
          grounding === 'unresolved' ? 'claim--unresolved' : '',
        ]
          .filter(Boolean)
          .join(' ')}
        aria-pressed={active}
        aria-expanded={peek !== null}
        aria-describedby={descriptionId}
        data-claim-id={claim.id}
        onClick={handleActivate}
      >
        <span className="claim__marker">[{number}]</span>
        <span className="claim__body">
          <span className="claim__text">
            {claim.text}
            <span className="claim-row__quotes" aria-hidden="true">
              {quotes.map((quote) => (
                <sup
                  key={quote.index}
                  className="claim-row__quote"
                  title={`Quote ${quote.index + 1}${
                    quote.page === null ? ' · not found' : ` · p. ${quote.page}`
                  }`}
                >
                  [{quote.index + 1}]
                </sup>
              ))}
            </span>
          </span>
          <span className="claim__meta">
            <span className={`kind kind--${claim.kind}`}>{claim.kind}</span>
            <span className={`claim-row__grounding claim-row__grounding--${grounding}`}>
              {GROUNDING_LABEL[grounding]}
            </span>
          </span>
        </span>
        <span id={descriptionId} className="sr-only">
          {quotes.map((quote) => quote.text).join(' ')}
        </span>
      </button>

      {peek === null ? null : (
        <QuotePeek
          quotes={quotes}
          side={peek.side}
          top={peek.top}
          left={peek.left}
          width={peek.width}
          onJump={handleActivate}
          onClose={() => closePeek(true)}
        />
      )}
    </div>
  );
}
