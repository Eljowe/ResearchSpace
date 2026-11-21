/**
 * Grounding coverage (ARCHITECTURE section 7.6).
 *
 * A claim is resolved only when *every* quote it carries resolved to a real
 * span of the document. Anchors are rows produced by the anchor pass; a claim
 * with no anchor rows (or fewer rows than quotes) counts as unresolved, so a
 * dropped quote can never silently inflate coverage.
 *
 * Pure and synchronous: no I/O, no React. The reader badge, the warning banner
 * and the per-section regenerate list all read the same numbers from here.
 */

import type { AnchorMethod, AnchorRect } from '../anchor/types';
import type { Brief } from './schema';

/** Below this coverage the badge turns amber and a warning is shown. */
export const GROUNDING_WARN = 0.8;

/** ARCHITECTURE 7.6: a resolved anchor needs at least this confidence. */
export const RESOLVED_MIN_CONFIDENCE = 0.9;

/**
 * One stored anchor row for a brief claim quote (DATA-MODEL `anchors`).
 *
 * `method: 'orphan'` is the status flag for a quote the resolver could not
 * find: the row is kept, the claim is not dropped, and the UI renders the
 * quote as unresolved.
 */
export interface ClaimAnchor {
  claimId: string;
  /** Section of the claim, so a regenerate can replace one section's rows. */
  sectionId: string;
  /** Index of the quote inside `claim.quotes`. */
  quoteIndex: number;
  /** The quote text as submitted, verbatim from the brief. */
  quote: string;
  /** 1-based page; null for an orphan. */
  page: number | null;
  rects: AnchorRect[];
  prefix: string;
  suffix: string;
  /** Original `docText` offsets; null for an orphan. */
  charStart: number | null;
  charEnd: number | null;
  method: AnchorMethod;
  /** 0..1; 0 for orphans. */
  confidence: number;
}

export interface CoverageStats {
  resolvedClaims: number;
  totalClaims: number;
  /** 0..1; 0 when the brief carries no claims. */
  coverage: number;
  /** Anchor-level counts for the badge tooltip. */
  exactQuotes: number;
  fuzzyQuotes: number;
  orphanQuotes: number;
}

export type CoverageTone = 'ok' | 'warning';

/** Per-claim grounding verdict used by the claim badge. */
export type ClaimGrounding = 'exact' | 'fuzzy' | 'unresolved';

export interface SectionCoverage extends CoverageStats {
  sectionId: string;
  tone: CoverageTone;
}

/** A resolved anchor: found in the document and confident enough to trust. */
export function isAnchorResolved(anchor: ClaimAnchor): boolean {
  return anchor.method !== 'orphan' && anchor.confidence >= RESOLVED_MIN_CONFIDENCE;
}

function coverageRatio(resolved: number, total: number): number {
  return total === 0 ? 0 : resolved / total;
}

/** `ok` at or above the threshold, `warning` below it. */
export function coverageTone(coverage: number): CoverageTone {
  if (!Number.isFinite(coverage)) return 'warning';
  return coverage >= GROUNDING_WARN ? 'ok' : 'warning';
}

export function coveragePercent(stats: CoverageStats): number {
  return Math.round(stats.coverage * 100);
}

/**
 * Claim verdict for the row badge: any missing or orphan anchor wins (red),
 * otherwise any fuzzy/context anchor downgrades an all-exact claim to amber.
 */
export function claimGrounding(
  quoteCount: number,
  anchors: readonly ClaimAnchor[],
): ClaimGrounding {
  const byQuote = new Map<number, ClaimAnchor>();
  for (const anchor of anchors) {
    if (anchor.quoteIndex >= 0 && anchor.quoteIndex < quoteCount) {
      byQuote.set(anchor.quoteIndex, anchor);
    }
  }

  let exact = true;
  for (let index = 0; index < quoteCount; index += 1) {
    const anchor = byQuote.get(index);
    if (anchor === undefined || !isAnchorResolved(anchor)) return 'unresolved';
    if (anchor.method !== 'exact') exact = false;
  }
  return exact ? 'exact' : 'fuzzy';
}

/** Anchors that belong to one claim, ordered by quote index. */
export function anchorsForClaim(anchors: readonly ClaimAnchor[], claimId: string): ClaimAnchor[] {
  return anchors
    .filter((anchor) => anchor.claimId === claimId)
    .sort((a, b) => a.quoteIndex - b.quoteIndex);
}

interface QuoteTally {
  exact: number;
  fuzzy: number;
  orphan: number;
}

function tallyQuote(tally: QuoteTally, anchor: ClaimAnchor): void {
  if (!isAnchorResolved(anchor)) tally.orphan += 1;
  else if (anchor.method === 'exact') tally.exact += 1;
  else tally.fuzzy += 1;
}

function statsFrom(
  claims: readonly { id: string; quotes: readonly unknown[] }[],
  anchors: readonly ClaimAnchor[],
): { resolvedClaims: number; totalClaims: number; coverage: number } {
  const byClaim = new Map<string, ClaimAnchor[]>();
  for (const anchor of anchors) {
    const list = byClaim.get(anchor.claimId) ?? [];
    list.push(anchor);
    byClaim.set(anchor.claimId, list);
  }

  let resolved = 0;
  for (const claim of claims) {
    const quoteAnchors = byClaim.get(claim.id) ?? [];
    const complete =
      quoteAnchors.length >= claim.quotes.length &&
      quoteAnchors.length > 0 &&
      claim.quotes.every((_, index) => {
        const anchor = quoteAnchors.find((candidate) => candidate.quoteIndex === index);
        return anchor !== undefined && isAnchorResolved(anchor);
      });
    if (complete) resolved += 1;
  }

  return {
    resolvedClaims: resolved,
    totalClaims: claims.length,
    coverage: coverageRatio(resolved, claims.length),
  };
}

/**
 * Coverage over every claim in the brief. Anchors for other claims are ignored;
 * a quote with no anchor keeps its claim unresolved.
 */
export function computeCoverage(brief: Brief, anchors: readonly ClaimAnchor[]): CoverageStats {
  const claims = brief.sections.flatMap((section) => section.claims);
  const claimIds = new Set(claims.map((claim) => claim.id));
  const scoped = anchors.filter((anchor) => claimIds.has(anchor.claimId));

  const tally: QuoteTally = { exact: 0, fuzzy: 0, orphan: 0 };
  for (const anchor of scoped) tallyQuote(tally, anchor);

  return {
    ...statsFrom(claims, scoped),
    exactQuotes: tally.exact,
    fuzzyQuotes: tally.fuzzy,
    orphanQuotes: tally.orphan,
  };
}

/**
 * Coverage per brief section, in brief order. Used by the amber warning to name
 * the weakest sections and offer one regenerate action per section.
 */
export function sectionCoverage(brief: Brief, anchors: readonly ClaimAnchor[]): SectionCoverage[] {
  return brief.sections.map((section) => {
    const claimIds = new Set(section.claims.map((claim) => claim.id));
    const scoped = anchors.filter((anchor) => claimIds.has(anchor.claimId));
    const tally: QuoteTally = { exact: 0, fuzzy: 0, orphan: 0 };
    for (const anchor of scoped) tallyQuote(tally, anchor);
    const stats = statsFrom(section.claims, scoped);
    return {
      sectionId: section.sectionId,
      ...stats,
      exactQuotes: tally.exact,
      fuzzyQuotes: tally.fuzzy,
      orphanQuotes: tally.orphan,
      tone: coverageTone(stats.coverage),
    };
  });
}
