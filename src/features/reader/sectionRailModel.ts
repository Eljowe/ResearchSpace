/**
 * Pure model behind the reader's section rail (M2-02).
 *
 * Keeps list construction, glyphs, indentation, current-section tracking and
 * jump targets out of the component so the behaviour is unit-testable without
 * a DOM.
 */

import type { LayoutItem } from '../../lib/anchor/types';
import { topForPage } from '../../lib/readerViewport';
import type { SectionKind, SectionNode } from '../../lib/text/sections';

export interface RailSection {
  id: string;
  title: string;
  kind: SectionKind;
  /** 1 for top-level sections; drives visual indentation. */
  level: number;
  /** 1-based page where the section starts. */
  page: number;
  /** 1-based page where the section ends, for current-section tracking. */
  pageEnd: number;
  charStart: number;
  charEnd: number;
}

export interface SectionJumpTarget {
  page: number;
  /** Position inside the page, 0..1 from the top. */
  yFraction: number;
}

const GLYPHS: Record<SectionKind, string> = {
  abstract: 'A',
  heading: '§',
  references: 'R',
  acknowledgments: '✓',
  annex: '+',
};

/** A flat, render-ready outline from the detector's tree. */
export function buildRailSections(sections: readonly SectionNode[]): RailSection[] {
  return sections.map((section) => ({
    id: section.id,
    title: section.title,
    kind: section.kind,
    level: section.level,
    page: section.pageStart,
    pageEnd: section.pageEnd,
    charStart: section.charStart,
    charEnd: section.charEnd,
  }));
}

/** A text glyph per section kind, so colour is never the only signal. */
export function sectionGlyph(kind: SectionKind): string {
  return GLYPHS[kind];
}

/** Left padding in CSS pixels for a section level. */
export function sectionIndent(level: number): number {
  const safeLevel = Number.isFinite(level) ? Math.max(1, Math.floor(level)) : 1;
  return (safeLevel - 1) * 12;
}

/**
 * The current section from the topmost visible page. Preference goes to the
 * last section whose page span contains the page (so a nested subsection
 * starting on the same page wins); outside every span, the last section that
 * started at or before the page is kept.
 */
export function currentSectionId(sections: readonly RailSection[], page: number): string | null {
  if (sections.length === 0 || !Number.isFinite(page)) return null;

  let containing: string | null = null;
  let before: string | null = null;

  for (const section of sections) {
    if (section.page > page) break;
    before = section.id;
    if (section.pageEnd >= page) containing = section.id;
  }

  return containing ?? before;
}

/** The page a section click should scroll to. */
export function sectionTargetPage(section: RailSection): number {
  return section.page;
}

/** The scroll-container offset of a section's starting page. */
export function sectionScrollTop(section: RailSection, pageTops: readonly number[]): number {
  return topForPage(section.page, pageTops);
}

/**
 * First layout item belonging to a section, translated to a page plus a
 * vertical fraction so the document pane can scroll to the heading itself
 * rather than the page top. Falls back to the page top when the section has no
 * items or the page height is unknown.
 */
export function sectionJumpTarget(
  section: RailSection,
  items: readonly LayoutItem[],
  pageHeightsPt: readonly number[],
): SectionJumpTarget {
  const pageHeight = pageHeightsPt[section.page - 1] ?? 0;
  if (!(pageHeight > 0)) return { page: section.page, yFraction: 0 };

  let fallback: LayoutItem | null = null;
  for (const item of items) {
    if (item.page !== section.page) continue;
    fallback ??= item;
    if (item.charStart >= section.charStart) {
      return {
        page: section.page,
        yFraction: clampFraction(item.y / pageHeight),
      };
    }
  }

  return {
    page: section.page,
    yFraction: fallback === null ? 0 : clampFraction(fallback.y / pageHeight),
  };
}

function clampFraction(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}
