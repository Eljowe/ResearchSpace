import type { ReactNode, Ref } from 'react';
import type { ReadingStatus } from './readingStatus';
import { ResizeHandle } from './ResizeHandle';
import { sectionGlyph, sectionIndent, type RailSection } from './sectionRailModel';

/** The inline annotation split: the current height and the room the rail offers. */
export interface RailAnnotationSplit {
  /** Applied height of the annotation inspector in px. */
  height: number;
  min: number;
  max: number;
  onChange: (height: number) => void;
  onCommit: (height: number) => void;
}

export interface SectionRailProps {
  sections: readonly RailSection[];
  currentId: string | null;
  pageCount: number;
  annotationCount: number;
  /** Annotation count per section id, from `annotationCountsBySection`. */
  annotationCounts?: Readonly<Record<string, number>> | undefined;
  /** The annotation inspector, mounted below the section list in full mode. */
  annotationPanel?: ReactNode | undefined;
  /**
   * Present only when `annotationPanel` is the inline inspector: renders the
   * horizontal handle between the section list and the panel. The glyph-mode
   * flyout fills its own frame and gets no split.
   */
  annotationSplit?: RailAnnotationSplit | undefined;
  /** The `aside` element, so the reader can measure the split's available room. */
  railRef?: Ref<HTMLElement> | undefined;
  /** True below the `full` shell mode: the rail is a bare glyph strip. */
  glyph?: boolean;
  /** True when the toolbar's Sections toggle closed the rail. */
  collapsed?: boolean;
  readingStatus: ReadingStatus;
  backlinkCount: number;
  /** True when the backlink read failed; the footer offers a retry. */
  backlinksFailed?: boolean | undefined;
  onSelect: (section: RailSection) => void;
  onOpenBacklinks: () => void;
  onRetryBacklinks?: (() => void) | undefined;
}

/**
 * Left rail: detected sections with kind glyph, title and page. Below `full`
 * the CSS collapses it to a glyph strip; the buttons keep their full labels so
 * screen readers and the keyboard are unaffected by the visual collapse. The
 * toolbar owns the annotation toggle at every width, so the rail head is just
 * its title.
 */
export function SectionRail({
  sections,
  currentId,
  pageCount,
  annotationCount,
  annotationCounts,
  annotationPanel,
  annotationSplit,
  railRef,
  glyph = false,
  collapsed = false,
  readingStatus,
  backlinkCount,
  backlinksFailed = false,
  onSelect,
  onOpenBacklinks,
  onRetryBacklinks,
}: SectionRailProps) {
  const split = annotationSplit !== undefined && annotationPanel != null ? annotationSplit : null;

  return (
    <aside
      id="reader-rail"
      ref={railRef}
      className={[
        'reader-rail',
        glyph ? 'reader-rail--glyph' : '',
        split === null ? '' : 'reader-rail--split',
        collapsed ? 'reader-rail--collapsed' : '',
      ]
        .filter((name) => name.length > 0)
        .join(' ')}
      aria-label="Sections"
      hidden={collapsed}
    >
      <div className="reader-rail__head">
        <h2 className="reader-rail__title">Sections</h2>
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
              const count = annotationCounts?.[section.id] ?? 0;
              return (
                <button
                  key={section.id}
                  type="button"
                  className={active ? 'section-item section-item--active' : 'section-item'}
                  style={{ paddingLeft: 10 + sectionIndent(section.level) }}
                  aria-current={active ? 'location' : undefined}
                  aria-label={`${section.title}, page ${section.page}${
                    count > 0 ? `, ${count} ${count === 1 ? 'annotation' : 'annotations'}` : ''
                  }`}
                  title={`${section.title} — page ${section.page}`}
                  onClick={() => onSelect(section)}
                >
                  <span className="section-item__glyph" aria-hidden="true">
                    {sectionGlyph(section.kind)}
                  </span>
                  <span className="section-item__label">{section.title}</span>
                  {count > 0 ? (
                    <span
                      className="section-item__badge"
                      aria-hidden="true"
                      title={`${count} annotations`}
                      style={{ fontVariantNumeric: 'tabular-nums' }}
                    >
                      {count}
                    </span>
                  ) : null}
                  <span
                    className="section-item__page"
                    style={{ fontVariantNumeric: 'tabular-nums' }}
                  >
                    {section.page}
                  </span>
                </button>
              );
            })}
          </nav>
        )}
      </div>

      {split === null ? null : (
        <ResizeHandle
          orientation="horizontal"
          className="resize-handle--rail-split"
          value={split.height}
          min={split.min}
          max={split.max}
          label="Resize annotations"
          onChange={split.onChange}
          onCommit={split.onCommit}
        />
      )}

      {annotationPanel ?? null}

      <div className="reader-rail__footer">
        <span className="meta-line">
          <span>{pageCount} pages</span>
          <span>{annotationCount} annotations</span>
          <span className="reader-rail__reading">Reading: {readingStatus}</span>
          {backlinksFailed ? (
            <span>
              References unavailable.{' '}
              {onRetryBacklinks === undefined ? null : (
                <button
                  type="button"
                  className="reader-rail__reading"
                  style={{
                    border: 0,
                    background: 'none',
                    color: 'var(--accent-strong)',
                    font: 'inherit',
                    cursor: 'pointer',
                    padding: 0,
                    textAlign: 'left',
                  }}
                  onClick={onRetryBacklinks}
                >
                  Retry
                </button>
              )}
            </span>
          ) : backlinkCount > 0 ? (
            <span>
              <button
                type="button"
                className="reader-rail__reading"
                style={{
                  border: 0,
                  background: 'none',
                  color: 'var(--accent-strong)',
                  font: 'inherit',
                  cursor: 'pointer',
                  textAlign: 'left',
                }}
                onClick={onOpenBacklinks}
                title="Open the notes that reference this paper"
              >
                {backlinkCount} {backlinkCount === 1 ? 'note references' : 'notes reference'} this
                paper
              </button>
            </span>
          ) : (
            <span>No note references</span>
          )}
        </span>
      </div>
    </aside>
  );
}
