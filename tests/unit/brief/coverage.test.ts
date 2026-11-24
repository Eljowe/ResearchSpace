import { describe, expect, it } from 'vitest';
import type { AnchorMethod } from '../../../src/lib/anchor/types';
import {
  GROUNDING_WARN,
  anchorsForClaim,
  claimGrounding,
  computeCoverage,
  coverageTone,
  isAnchorResolved,
  sectionCoverage,
  type ClaimAnchor,
} from '../../../src/lib/brief/coverage';
import type { Brief, Claim } from '../../../src/lib/brief/schema';

function makeClaim(id: string, quoteCount = 1): Claim {
  return {
    id,
    text: `${id} claim text`,
    kind: 'claim',
    quotes: Array.from({ length: quoteCount }, (_, index) => ({
      text: `quote ${id} ${index + 1}`,
    })),
  };
}

function makeBrief(sections: readonly { id: string; claims: Claim[] }[]): Brief {
  return {
    tldr: 'Fixture brief.',
    sections: sections.map((section) => ({
      sectionId: section.id,
      summary: 'Fixture section.',
      claims: section.claims,
    })),
    terms: [],
    openQuestions: [],
    truncation: [],
  };
}

function makeAnchor(
  claimId: string,
  quoteIndex: number,
  method: AnchorMethod,
  confidence: number,
  sectionId = 's1',
): ClaimAnchor {
  const orphan = method === 'orphan';
  return {
    claimId,
    sectionId,
    quoteIndex,
    quote: `quote ${claimId} ${quoteIndex + 1}`,
    page: orphan ? null : 1,
    rects: orphan ? [] : [{ page: 1, x: 0, y: 0, w: 10, h: 10 }],
    prefix: '',
    suffix: '',
    charStart: orphan ? null : 0,
    charEnd: orphan ? null : 10,
    method,
    confidence,
  };
}

/** Five claims: four resolved, one orphan; coverage is exactly 0.8. */
function boundaryFixture(): { brief: Brief; anchors: ClaimAnchor[] } {
  const brief = makeBrief([
    { id: 's1', claims: [makeClaim('a'), makeClaim('b', 2)] },
    { id: 's2', claims: [makeClaim('c'), makeClaim('d'), makeClaim('e')] },
  ]);

  const anchors = [
    makeAnchor('a', 0, 'exact', 1),
    makeAnchor('b', 0, 'exact', 1, 's1'),
    makeAnchor('b', 1, 'fuzzy', 0.95, 's1'),
    makeAnchor('c', 0, 'exact', 1, 's2'),
    makeAnchor('d', 0, 'exact', 1, 's2'),
    makeAnchor('e', 0, 'orphan', 0, 's2'),
  ];

  return { brief, anchors };
}

describe('grounding coverage', () => {
  it('counts a claim only when every quote resolved', () => {
    const { brief, anchors } = boundaryFixture();
    const stats = computeCoverage(brief, anchors);

    expect(stats.totalClaims).toBe(5);
    expect(stats.resolvedClaims).toBe(4);
    expect(stats.coverage).toBe(0.8);
    expect(stats.exactQuotes).toBe(4);
    expect(stats.fuzzyQuotes).toBe(1);
    expect(stats.orphanQuotes).toBe(1);
    expect(coverageTone(stats.coverage)).toBe('ok');
  });

  it('leaves a multi-quote claim unresolved when one quote is an orphan', () => {
    const { brief, anchors } = boundaryFixture();
    const withOrphan = anchors.map((anchor) =>
      anchor.claimId === 'b' && anchor.quoteIndex === 1
        ? makeAnchor('b', 1, 'orphan', 0, 's1')
        : anchor,
    );

    const stats = computeCoverage(brief, withOrphan);
    expect(stats.resolvedClaims).toBe(3);
    expect(stats.coverage).toBeCloseTo(0.6);
    expect(claimGrounding(2, anchorsForClaim(withOrphan, 'b'))).toBe('unresolved');
  });

  it('distinguishes exact, fuzzy and unresolved claim verdicts', () => {
    const { brief, anchors } = boundaryFixture();
    const b = brief.sections[0]?.claims[1];
    if (b === undefined) throw new Error('fixture is missing claim b');

    expect(claimGrounding(1, anchorsForClaim(anchors, 'a'))).toBe('exact');
    expect(claimGrounding(b.quotes.length, anchorsForClaim(anchors, 'b'))).toBe('fuzzy');
    expect(claimGrounding(1, anchorsForClaim(anchors, 'e'))).toBe('unresolved');
    expect(claimGrounding(1, [])).toBe('unresolved');
  });

  it('orders anchors by quote index', () => {
    const { brief, anchors } = boundaryFixture();
    const b = brief.sections[0]?.claims[1];
    if (b === undefined) throw new Error('fixture is missing claim b');

    const ordered = anchorsForClaim([...anchors].reverse(), 'b');
    expect(ordered.map((anchor) => anchor.quoteIndex)).toEqual([0, 1]);
  });

  it('reports per-section coverage and tones', () => {
    const { brief, anchors } = boundaryFixture();
    const sections = sectionCoverage(brief, anchors);

    expect(sections.map((section) => section.sectionId)).toEqual(['s1', 's2']);
    expect(sections[0]?.coverage).toBe(1);
    expect(sections[0]?.tone).toBe('ok');
    expect(sections[1]?.coverage).toBeCloseTo(2 / 3);
    expect(sections[1]?.tone).toBe('warning');
  });

  it('treats the 0.8 threshold as inclusive and below it as a warning', () => {
    expect(GROUNDING_WARN).toBe(0.8);
    expect(coverageTone(0.8)).toBe('ok');
    expect(coverageTone(0.799999)).toBe('warning');
    expect(coverageTone(Number.NaN)).toBe('warning');
  });

  it('returns zero coverage for a brief with no claims', () => {
    const stats = computeCoverage(makeBrief([{ id: 's1', claims: [] }]), []);
    expect(stats).toMatchObject({ resolvedClaims: 0, totalClaims: 0, coverage: 0 });
    expect(coverageTone(stats.coverage)).toBe('warning');
  });
});

describe('anchor resolution threshold', () => {
  it('requires a non-orphan method and 0.9 confidence', () => {
    expect(isAnchorResolved(makeAnchor('a', 0, 'exact', 1))).toBe(true);
    expect(isAnchorResolved(makeAnchor('a', 0, 'fuzzy', 0.94))).toBe(true);
    expect(isAnchorResolved(makeAnchor('a', 0, 'fuzzy', 0.899))).toBe(false);
    expect(isAnchorResolved(makeAnchor('a', 0, 'context', 0.75))).toBe(false);
    expect(isAnchorResolved(makeAnchor('a', 0, 'orphan', 1))).toBe(false);
  });
});
