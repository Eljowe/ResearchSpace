/**
 * Grounding coverage badge and the amber regenerate warning (UX section 13).
 *
 * The numbers and the tone come from `lib/brief/coverage`; this component only
 * renders them. Per-section regenerate is a callback so the reader owns the
 * async call and the badge stays presentational.
 *
 * The badge is the disclosure control for the per-section breakdown. It stays
 * non-modal: the panel opens below it, Escape closes it and returns focus to the
 * badge, and nothing behind it is made inert.
 */

import { useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  GROUNDING_WARN,
  coveragePercent,
  coverageTone,
  type CoverageStats,
  type SectionCoverage,
} from '../../lib/brief/coverage';
import './coverage.css';

export interface CoverageBadgeProps {
  coverage: CoverageStats;
  /** Per-section stats in brief order, from `sectionCoverage`. */
  sections: readonly SectionCoverage[];
  /** Section currently regenerating, or null. */
  regeneratingSectionId: string | null;
  /**
   * Why per-section regeneration is unavailable, or null. Set when the shown
   * brief is outdated: a current section must never be merged into a record
   * written from other text or an older prompt family.
   */
  regenerateDisabledReason?: string | null;
  onRegenerateSection: (sectionId: string) => void;
}

export function CoverageBadge({
  coverage,
  sections,
  regeneratingSectionId,
  regenerateDisabledReason = null,
  onRegenerateSection,
}: CoverageBadgeProps) {
  const tone = coverageTone(coverage.coverage);
  const percent = coveragePercent(coverage);
  const summary =
    `${coverage.resolvedClaims} of ${coverage.totalClaims} claims resolved ` +
    `(${coverage.exactQuotes} exact, ${coverage.fuzzyQuotes} fuzzy, ` +
    `${coverage.orphanQuotes} orphaned)`;
  const [open, setOpen] = useState(tone === 'warning');
  const badgeRef = useRef<HTMLButtonElement>(null);
  const panelId = useId();

  const close = (): void => {
    setOpen(false);
    badgeRef.current?.focus();
  };

  const handleEscape = (event: ReactKeyboardEvent<HTMLElement>): void => {
    if (event.key !== 'Escape' || !open) return;
    event.preventDefault();
    event.stopPropagation();
    close();
  };

  return (
    <div className={`coverage coverage--${tone}`}>
      <span className="sr-only" role="status">
        {summary}
      </span>
      <button
        ref={badgeRef}
        type="button"
        className={`coverage__badge coverage__badge--${tone}`}
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={`${summary}; ${percent}% coverage. ${
          open ? 'Hide' : 'Show'
        } the per-section breakdown`}
        title={summary}
        onClick={() => setOpen((current) => !current)}
        onKeyDown={handleEscape}
      >
        {tone === 'warning' ? (
          <span className="coverage__mark" aria-hidden="true">
            !
          </span>
        ) : (
          <span className="coverage__dot" aria-hidden="true" />
        )}
        {coverage.resolvedClaims} of {coverage.totalClaims} claims grounded
        <span className="coverage__percent mono">{percent}%</span>
      </button>

      {open ? (
        <div
          id={panelId}
          className={tone === 'warning' ? 'coverage__warning' : 'coverage__panel'}
          onKeyDown={handleEscape}
        >
          {tone === 'warning' && coverage.totalClaims > 0 ? (
            <p>
              Coverage is {percent}%, below the {Math.round(GROUNDING_WARN * 100)}% target.
              Regenerate a weak section to re-ground its claims.
            </p>
          ) : null}
          {sections.length === 0 ? (
            <p className="field__hint coverage__empty">This brief has no sections yet.</p>
          ) : (
            <>
              {regenerateDisabledReason === null ? null : (
                <p className="field__hint">{regenerateDisabledReason}</p>
              )}
              <ul className="coverage__warning-list">
                {sections.map((section) => {
                  const busy = section.sectionId === regeneratingSectionId;
                  return (
                    <li className="coverage__warning-item" key={section.sectionId}>
                      <span>
                        {section.sectionId}, {section.resolvedClaims}/{section.totalClaims} grounded
                      </span>
                      <button
                        type="button"
                        className="btn btn--sm"
                        disabled={
                          regeneratingSectionId !== null || regenerateDisabledReason !== null
                        }
                        title={regenerateDisabledReason ?? undefined}
                        onClick={() => onRegenerateSection(section.sectionId)}
                      >
                        {busy ? 'Regenerating…' : 'Regenerate'}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}
