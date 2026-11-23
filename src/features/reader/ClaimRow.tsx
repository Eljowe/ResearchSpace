/**
 * One claim in the brief pane (UX 5.2, 6, 18).
 *
 * The row is a button so the keyboard reaches it; the quote is shown inline in
 * the row, and clicking jumps to the passage. Quote-to-anchor pairing gives the
 * superscripts their page hints.
 */

import { useId, useMemo } from 'react';
import { claimGrounding, type ClaimAnchor } from '../../lib/brief/coverage';
import type { Claim } from '../../lib/brief/schema';
import { claimQuantities } from './briefView';

export interface ClaimRowProps {
  claim: Claim;
  /** 1-based position across the whole brief. */
  number: number;
  /** Anchors belonging to this claim, in quote order. */
  anchors: readonly ClaimAnchor[];
  active: boolean;
  onActivate: (claimId: string) => void;
}

const GROUNDING_LABEL = {
  exact: 'exact',
  fuzzy: 'fuzzy',
  unresolved: 'not found',
} as const;

export function ClaimRow({ claim, number, anchors, active, onActivate }: ClaimRowProps) {
  const descriptionId = useId();

  const quoteMarks = useMemo(() => {
    const pageByQuote = new Map<number, number | null>();
    for (const anchor of anchors) {
      if (anchor.claimId === claim.id) pageByQuote.set(anchor.quoteIndex, anchor.page);
    }

    return claim.quotes.map((quote, index) => ({
      index,
      text: quote.text,
      page: pageByQuote.has(index) ? (pageByQuote.get(index) ?? null) : (quote.page ?? null),
    }));
  }, [anchors, claim]);

  const grounding = claimGrounding(claim.quotes.length, anchors);
  const primaryQuote = quoteMarks[0];
  const quantities = claimQuantities(claim);

  return (
    <div className="claim-row" data-claim-row={claim.id}>
      <button
        type="button"
        className={[
          'claim',
          active ? 'claim--active' : '',
          grounding === 'unresolved' ? 'claim--unresolved' : '',
        ]
          .filter(Boolean)
          .join(' ')}
        aria-pressed={active}
        aria-describedby={descriptionId}
        data-claim-id={claim.id}
        onClick={() => onActivate(claim.id)}
      >
        <span className="claim__marker">[{number}]</span>
        <span className="claim__body">
          <span className="claim__text">
            {claim.text}
            <span className="claim-row__quotes" aria-hidden="true">
              {quoteMarks.map((quote) => (
                <sup
                  key={quote.index}
                  className="claim-row__quote"
                  title={`Quote ${quote.index + 1}${
                    quote.page === null ? ', not found' : `, p. ${quote.page}`
                  }`}
                >
                  [{quote.index + 1}]
                </sup>
              ))}
            </span>
            {primaryQuote === undefined ? null : (
              <span className="claim__quote">{primaryQuote.text}</span>
            )}
          </span>
          <span className="claim__meta">
            <span className={`kind kind--${claim.kind}`}>{claim.kind}</span>
            {quantities.metric.length === 0 ? null : (
              <span className="claim-quantity" title="Metric, copied from the quote">
                {quantities.metric}
              </span>
            )}
            {quantities.value.length === 0 ? null : (
              <span className="claim-quantity" title="Value, copied from the quote">
                {quantities.value}
              </span>
            )}
            {quantities.comparison.length === 0 ? null : (
              <span className="claim-quantity" title="Comparison, copied from the quote">
                {quantities.comparison}
              </span>
            )}
            <span className={`claim-row__grounding claim-row__grounding--${grounding}`}>
              {GROUNDING_LABEL[grounding]}
            </span>
          </span>
        </span>
        <span id={descriptionId} className="sr-only">
          {quoteMarks.map((quote) => quote.text).join(' ')}
        </span>
      </button>
    </div>
  );
}
