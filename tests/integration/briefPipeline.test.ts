/**
 * End-to-end brief pipeline on a real fixture (TASKS M2-08/M2-09/M2-10).
 *
 * E01.pdf -> extraction -> DocIndex -> section detection -> document-mode
 * mock -> grounding anchors -> coverage. It is the acceptance check for the
 * renderer pipeline: coverage is computed from real resolved spans, the
 * planted quote survives as an orphan, and the cache suppresses a second
 * provider call.
 */

import { describe, expect, it } from 'vitest';
import { buildDocIndex } from '../../src/lib/anchor/docIndex';
import { briefSchema } from '../../src/lib/brief/schema';
import { claimGrounding, type ClaimAnchor } from '../../src/lib/brief/coverage';
import { createMemoryRepository } from '../../src/db/memory';
import { detectSections } from '../../src/lib/text/sections';
import { extractPaper } from '../../src/services/pdf/extract';
import { PLANTED_QUOTE, createMockProvider } from '../../src/services/llm/mock';
import type { LlmProvider } from '../../src/services/llm/provider';
import {
  buildPromptSections,
  generateGroundedBrief,
  type GroundedBriefReady,
} from '../../src/services/brief/generate';

const nodeFsModule = 'node:fs/promises';
const { readFile } = (await import(/* @vite-ignore */ nodeFsModule)) as {
  readFile: (path: string) => Promise<Uint8Array>;
};

const PDF_PATH = 'tests/fixtures/pdfs/E01.pdf';
const SECTION_LIMIT = 3;
const BOUNDS_TOLERANCE = 2;
const TIMEOUT_MS = 30_000;

interface CountingProvider {
  provider: LlmProvider;
  completions: () => number;
}

function countingDocumentProvider(): CountingProvider {
  const mock = createMockProvider({
    mode: 'document',
    usage: { inputTokens: 100, outputTokens: 50 },
  });
  let calls = 0;

  return {
    provider: {
      id: mock.id,
      label: mock.label,
      summarise: (request) => mock.summarise(request),
      chat: (request) => mock.chat(request),
      complete: (request) => {
        calls += 1;
        return mock.complete(request);
      },
    },
    completions: () => calls,
  };
}

function pageBounds(
  pages: readonly { page: number; width: number; height: number }[],
): Map<number, { width: number; height: number }> {
  return new Map(pages.map((page) => [page.page, { width: page.width, height: page.height }]));
}

function assertRectsInsidePages(
  anchors: readonly ClaimAnchor[],
  pages: readonly { page: number; width: number; height: number }[],
): void {
  const bounds = pageBounds(pages);
  for (const anchor of anchors) {
    if (anchor.method === 'orphan') continue;
    for (const rect of anchor.rects) {
      const page = bounds.get(rect.page);
      if (page === undefined) throw new Error(`anchor rect on unknown page ${rect.page}`);
      expect(rect.x).toBeGreaterThanOrEqual(-BOUNDS_TOLERANCE);
      expect(rect.y).toBeGreaterThanOrEqual(-BOUNDS_TOLERANCE);
      expect(rect.x + rect.w).toBeLessThanOrEqual(page.width + BOUNDS_TOLERANCE);
      expect(rect.y + rect.h).toBeLessThanOrEqual(page.height + BOUNDS_TOLERANCE);
    }
  }
}

function requireReady(
  result: Awaited<ReturnType<typeof generateGroundedBrief>>,
): GroundedBriefReady {
  if (result.status !== 'ready') {
    throw new Error(`brief failed: ${result.error.code} ${result.error.message}`);
  }
  return result;
}

describe('grounded brief pipeline on E01', () => {
  it(
    'grounds the first three sections, keeps the planted orphan, and caches the result',
    async () => {
      const extraction = await extractPaper(new Uint8Array(await readFile(PDF_PATH)));
      const docIndex = buildDocIndex({
        docText: extraction.docText,
        layout: extraction.layout,
      });
      const detected = detectSections({
        items: extraction.layout.items,
        docText: extraction.docText,
        norm: docIndex.norm,
        segments: docIndex.segments,
      });
      const sections = buildPromptSections(extraction.docText, detected).slice(0, SECTION_LIMIT);
      expect(sections.length).toBe(SECTION_LIMIT);

      const repository = createMemoryRepository();
      const counter = countingDocumentProvider();
      const input = {
        sourceId: 'E01',
        docIndex,
        sections,
        provider: counter.provider,
        source: { title: 'Attention Is All You Need', year: 2017 },
        model: 'mock-document',
        repository,
      } as const;

      const result = requireReady(await generateGroundedBrief(input));

      expect(briefSchema.safeParse(result.brief).success).toBe(true);
      expect(result.coverage.coverage).toBeGreaterThanOrEqual(0.8);
      expect(result.attempts).toBeGreaterThanOrEqual(1);
      expect(result.usage.inputTokens).toBeGreaterThan(0);
      expect(result.usage.outputTokens).toBeGreaterThan(0);

      assertRectsInsidePages(result.anchors, extraction.layout.pages);

      const planted = result.anchors.find((anchor) => anchor.quote === PLANTED_QUOTE);
      expect(planted).toBeDefined();
      expect(planted?.method).toBe('orphan');
      expect(planted?.page).toBeNull();
      expect(planted?.rects).toEqual([]);

      // Never dropped: the claim is still in the brief and is reported unresolved.
      const plantedClaim = result.brief.sections
        .flatMap((section) => section.claims)
        .find((claim) => claim.quotes.some((quote) => quote.text === PLANTED_QUOTE));
      expect(plantedClaim).toBeDefined();
      if (plantedClaim !== undefined) {
        const claimAnchors = result.anchors.filter((anchor) => anchor.claimId === plantedClaim.id);
        expect(claimGrounding(plantedClaim.quotes.length, claimAnchors)).toBe('unresolved');
      }

      const completionsAfterFirst = counter.completions();
      expect(completionsAfterFirst).toBe(1);

      const second = requireReady(await generateGroundedBrief(input));
      expect(second.cached).toBe(true);
      expect(counter.completions()).toBe(completionsAfterFirst);
      expect(second.coverage).toEqual(result.coverage);
      expect(second.anchors).toEqual(result.anchors);
    },
    TIMEOUT_MS,
  );
});
