/**
 * Grounding coverage badge and the amber regenerate warning (UX section 13).
 *
 * The numbers and the tone come from `lib/brief/coverage`; this component only
 * renders them. Per-section regenerate is a callback so the reader owns the
 * async call and the badge stays presentational.
 */

import {
  GROUNDING_WARN,
  coveragePercent,
  coverageTone,
  type CoverageStats,
  type SectionCoverage,
} from '../../lib/brief/coverage';

export interface CoverageBadgeProps {
  coverage: CoverageStats;
  /** Per-section stats in brief order, from `sectionCoverage`. */
  sections: readonly SectionCoverage[];
  /** Section currently regenerating, or null. */
  regeneratingSectionId: string | null;
  onRegenerateSection: (sectionId: string) => void;
}

/** Sections the warning asks to regenerate: the weakest ones first. */
function weakSections(sections: readonly SectionCoverage[]): SectionCoverage[] {
  const scored = sections.filter((section) => section.totalClaims > 0);
  const weak = scored.filter((section) => section.tone === 'warning');
  return weak.length > 0 ? weak : scored;
}

export function CoverageBadge({
  coverage,
  sections,
  regeneratingSectionId,
  onRegenerateSection,
}: CoverageBadgeProps) {
  const tone = coverageTone(coverage.coverage);
  const percent = coveragePercent(coverage);
  const summary =
    `${coverage.resolvedClaims} of ${coverage.totalClaims} claims resolved ` +
    `(${coverage.exactQuotes} exact, ${coverage.fuzzyQuotes} fuzzy, ` +
    `${coverage.orphanQuotes} orphaned)`;

  return (
    <div className={`coverage coverage--${tone}`}>
      <span
        className={`coverage__badge coverage__badge--${tone}`}
        role="status"
        aria-live="polite"
        title={summary}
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
      </span>

      {tone === 'warning' && coverage.totalClaims > 0 ? (
        <div className="coverage__warning">
          <p>
            Coverage is {percent}%, below the {Math.round(GROUNDING_WARN * 100)}% target. Regenerate
            a weak section to re-ground its claims.
          </p>
          <ul className="coverage__warning-list">
            {weakSections(sections).map((section) => {
              const busy = section.sectionId === regeneratingSectionId;
              return (
                <li className="coverage__warning-item" key={section.sectionId}>
                  <span>
                    {section.sectionId} · {section.resolvedClaims}/{section.totalClaims} grounded
                  </span>
                  <button
                    type="button"
                    className="btn btn--sm"
                    disabled={regeneratingSectionId !== null}
                    onClick={() => onRegenerateSection(section.sectionId)}
                  >
                    {busy ? 'Regenerating…' : 'Regenerate'}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
