/**
 * The anchor pass of the brief pipeline (TASKS M2-09).
 *
 * Every quote of every claim is resolved against the document index. The
 * resolver returns `null` when a quote cannot be located; that quote is still
 * stored, as an `orphan` anchor with no page or rectangles, because the claim
 * must stay visible with a warning (ARCHITECTURE 7.5: never delete a claim
 * because its anchor failed).
 *
 * Synchronous and free of I/O; it runs on the renderer thread after the model
 * call, and is cheap enough to re-run over one section for regeneration.
 */

import { resolveQuote } from '../../lib/anchor/resolve';
import type { DocIndex } from '../../lib/anchor/types';
import type { ClaimAnchor } from '../../lib/brief/coverage';
import type { Brief } from '../../lib/brief/schema';

/** A claim needs every quote resolved to count as grounded. */
export function anchorBrief(docIndex: DocIndex, brief: Brief): ClaimAnchor[] {
  const anchors: ClaimAnchor[] = [];

  for (const section of brief.sections) {
    for (const claim of section.claims) {
      claim.quotes.forEach((quote, quoteIndex) => {
        const options = quote.page === undefined ? undefined : { pageHint: quote.page };
        const match = resolveQuote(docIndex, quote.text, options);

        anchors.push(
          match === null
            ? {
                claimId: claim.id,
                sectionId: section.sectionId,
                quoteIndex,
                quote: quote.text,
                page: null,
                rects: [],
                prefix: '',
                suffix: '',
                charStart: null,
                charEnd: null,
                method: 'orphan',
                confidence: 0,
              }
            : {
                claimId: claim.id,
                sectionId: section.sectionId,
                quoteIndex,
                quote: quote.text,
                page: match.page,
                rects: match.rects,
                prefix: match.prefix,
                suffix: match.suffix,
                charStart: match.charStart,
                charEnd: match.charEnd,
                method: match.method,
                confidence: match.confidence,
              },
        );
      });
    }
  }

  return anchors;
}

/**
 * Re-anchor only the claims of one section, keeping every other row. Used by
 * per-section regeneration so a weak section can be refreshed without paying
 * for the whole paper.
 */
export function replaceSectionAnchors(
  anchors: readonly ClaimAnchor[],
  sectionId: string,
  replacements: readonly ClaimAnchor[],
): ClaimAnchor[] {
  return [
    ...anchors.filter((anchor) => anchor.sectionId !== sectionId),
    ...replacements.filter((anchor) => anchor.sectionId === sectionId),
  ];
}
