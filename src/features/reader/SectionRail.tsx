import type { ReadingStatus } from './readingStatus';
import { sectionGlyph, sectionIndent, type RailSection } from './sectionRailModel';

export interface SectionRailProps {
  sections: readonly RailSection[];
  currentId: string | null;
  pageCount: number;
  annotationCount: number;
  readingStatus: ReadingStatus;
  backlinkCount: number;
  onSelect: (section: RailSection) => void;
  onOpenBacklinks: () => void;
}

/**
 * Left rail: detected sections with kind glyph, title and page. Below 1100 px
 * CSS collapses it to a glyph strip; the buttons keep their full labels so
 * screen readers and the keyboard are unaffected by the visual collapse.
 */
export function SectionRail({
  sections,
  currentId,
  pageCount,
  annotationCount,
  readingStatus,
  backlinkCount,
  onSelect,
  onOpenBacklinks,
}: SectionRailProps) {
  return (
    <aside className="reader-rail" aria-label="Sections">
      <div className="reader-rail__head">
        <span className="eyebrow">Sections</span>
        <span className="reader-rail__mark" aria-hidden="true">
          §
        </span>
      </div>

      <div className="reader-rail__scroll">
        {sections.length === 0 ? (
          <p className="reader-rail__empty">No sections detected.</p>
        ) : (
          <nav aria-label="Document sections">
            {sections.map((section) => {
              const active = section.id === currentId;
              return (
                <button
                  key={section.id}
                  type="button"
                  className={active ? 'section-item section-item--active' : 'section-item'}
                  style={{ paddingLeft: 10 + sectionIndent(section.level) }}
                  aria-current={active ? 'location' : undefined}
                  aria-label={`${section.title}, page ${section.page}`}
                  title={`${section.title} — page ${section.page}`}
                  onClick={() => onSelect(section)}
                >
                  <span className="section-item__glyph" aria-hidden="true">
                    {sectionGlyph(section.kind)}
                  </span>
                  <span className="section-item__label">{section.title}</span>
                  <span className="section-item__page mono">{section.page}</span>
                </button>
              );
            })}
          </nav>
        )}
      </div>

      <div className="reader-rail__footer">
        <span>{pageCount} pages</span>
        <span aria-hidden="true">·</span>
        <span>{annotationCount} annotations</span>
        <span aria-hidden="true">·</span>
        <span className="reader-rail__reading">Reading: {readingStatus}</span>
        <span aria-hidden="true">·</span>
        {backlinkCount > 0 ? (
          <button
            type="button"
            className="reader-rail__reading"
            style={{
              border: 0,
              padding: 0,
              background: 'none',
              color: 'var(--accent-strong)',
              font: 'inherit',
              cursor: 'pointer',
              textAlign: 'left',
            }}
            onClick={onOpenBacklinks}
            title="Open the notes that reference this paper"
          >
            {backlinkCount} {backlinkCount === 1 ? 'note references' : 'notes reference'} this paper
          </button>
        ) : (
          <span>No note references</span>
        )}
      </div>
    </aside>
  );
}
