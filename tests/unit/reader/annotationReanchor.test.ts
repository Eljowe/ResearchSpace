import { describe, expect, it } from 'vitest';
import type { AnchorMatch, DocIndex } from '../../../src/lib/anchor/types';
import { resolveQuote } from '../../../src/lib/anchor/resolve';
import { planAnnotationReanchor } from '../../../src/features/reader/annotationReanchor';
import type { AnnotationRecord } from '../../../src/services/contracts';
import { buildDoc } from '../anchor/helpers';

const OPENING = 'Earlier work processed each token from left to right without any recurrence.';
const QUOTE =
  'We observe that the proposed attention mechanism improves translation quality on every ' +
  'benchmark we evaluate.';
const CLOSING =
  'The encoder maps the input tokens into a continuous representation of the sequence.';
const LAST = 'We trained the model on eight GPUs for twelve hours and report the results below.';
const HEADER =
  'Synthetic header line that a changed extractor version could emit ahead of the body text.';
/** Same length ballpark, unrelated words: far below the 0.90 similarity line. */
const REPLACED_QUOTE =
  'A completely unrelated sentence about cooking pasta with tomato sauce and basil stands here.';

const SOURCE = [OPENING, QUOTE, CLOSING, LAST];
const NOW = new Date('2026-11-21T10:00:00.000Z');

const base = buildDoc(SOURCE, { perPage: 1 });
/** A re-extraction whose first page carries extra text; the quote stays on page 2. */
const insertedBlock = buildDoc([`${HEADER} ${OPENING}`, QUOTE, CLOSING, LAST], { perPage: 1 });
const replacedMiddle = buildDoc([OPENING, REPLACED_QUOTE, CLOSING, LAST], { perPage: 1 });

function resolved(doc: DocIndex, quote: string, pageHint: number): AnchorMatch {
  const match = resolveQuote(doc, quote, { pageHint });
  if (match === null) throw new Error('test setup: the quote did not resolve');
  return match;
}

/** The record the annotation store would hold for one resolved selection. */
function recordFor(doc: DocIndex, quote: string, pageHint: number, id = 'ann-1'): AnnotationRecord {
  const match = resolved(doc, quote, pageHint);
  const createdAt = '2026-11-21T09:00:00.000Z';
  return {
    id,
    sourceId: 'source-1',
    anchorId: `anchor-${id}`,
    kind: 'highlight',
    color: 'yellow',
    page: match.page,
    rects: match.rects.map((rect) => ({ ...rect })),
    bodyMd: null,
    createdAt,
    updatedAt: createdAt,
    anchor: {
      id: `anchor-${id}`,
      sourceId: 'source-1',
      sectionId: null,
      ownerKind: 'annotation',
      ownerId: id,
      quoteIndex: 0,
      quote: match.quote,
      page: match.page,
      rects: match.rects,
      prefix: match.prefix,
      suffix: match.suffix,
      charStart: match.charStart,
      charEnd: match.charEnd,
      method: match.method,
      confidence: match.confidence,
      createdAt,
      updatedAt: createdAt,
      orphanedAt: null,
    },
  };
}

/** The record after its planned update was written, as the store would hold it. */
function applyUpdate(record: AnnotationRecord, plan: ReturnType<typeof planAnnotationReanchor>) {
  const update = plan.updates.find((candidate) => candidate.annotationId === record.id);
  if (update === undefined) throw new Error('test setup: the annotation had no update');
  if (record.anchor === null) throw new Error('test setup: the annotation has no anchor');

  return {
    ...record,
    page: update.page,
    rects: update.rects,
    updatedAt: NOW.toISOString(),
    anchor: {
      ...record.anchor,
      page: update.page,
      rects: update.rects,
      charStart: update.charStart,
      charEnd: update.charEnd,
      prefix: update.prefix,
      suffix: update.suffix,
      method: update.method,
      confidence: update.confidence,
      updatedAt: NOW.toISOString(),
      orphanedAt: null,
    },
  } satisfies AnnotationRecord;
}

describe('planAnnotationReanchor', () => {
  it('moves a later-page annotation to the new offsets and keeps its page', () => {
    const record = recordFor(base, QUOTE, 2);
    expect(record.page).toBe(2);

    const plan = planAnnotationReanchor([record], insertedBlock, NOW);

    expect(plan.orphans).toEqual([]);
    expect(plan.updates).toHaveLength(1);
    const update = plan.updates[0];
    if (update === undefined) throw new Error('expected one update');

    const expectedStart = insertedBlock.docText.indexOf(QUOTE);
    expect(update.annotationId).toBe(record.id);
    expect(update.page).toBe(2);
    expect(update.charStart).toBe(expectedStart);
    expect(update.charEnd).toBe(expectedStart + QUOTE.length);
    expect(update.charStart).toBeGreaterThan(record.anchor?.charStart ?? 0);
    expect(update.rects.length).toBeGreaterThan(0);
    expect(update.rects.every((rect) => rect.page === 2)).toBe(true);
    expect(update.method).toBe('exact');
    expect(update.confidence).toBe(1);
    expect(update.prefix.length).toBeLessThanOrEqual(32);
    expect(update.suffix.length).toBeLessThanOrEqual(32);
  });

  it('reports a quote that vanished as an orphan with the outcome reason', () => {
    const record = recordFor(base, QUOTE, 2);

    const plan = planAnnotationReanchor([record], replacedMiddle, NOW);

    expect(plan.updates).toEqual([]);
    expect(plan.orphans).toHaveLength(1);
    expect(plan.orphans[0]?.annotationId).toBe(record.id);
    expect(['no-exact', 'no-context', 'quote-missing']).toContain(plan.orphans[0]?.reason);
  });

  it('leaves an annotation without an anchor untouched', () => {
    const withAnchor = recordFor(base, QUOTE, 2);
    const withoutAnchor: AnnotationRecord = { ...withAnchor, id: 'ann-2', anchor: null };

    const plan = planAnnotationReanchor([withoutAnchor], insertedBlock, NOW);

    expect(plan.updates).toEqual([]);
    expect(plan.orphans).toEqual([]);
  });

  it('is idempotent: a second plan over the updated record has no updates', () => {
    const record = recordFor(base, QUOTE, 2);
    const first = planAnnotationReanchor([record], insertedBlock, NOW);
    const updated = applyUpdate(record, first);

    const second = planAnnotationReanchor([updated], insertedBlock, NOW);

    expect(second.updates).toEqual([]);
    expect(second.orphans).toEqual([]);
  });

  it('skips an anchor already marked orphan', () => {
    const record = recordFor(base, QUOTE, 2);
    const orphan: AnnotationRecord =
      record.anchor === null
        ? record
        : { ...record, anchor: { ...record.anchor, method: 'orphan' } };

    const plan = planAnnotationReanchor([orphan], insertedBlock, NOW);

    expect(plan.updates).toEqual([]);
    expect(plan.orphans).toEqual([]);
  });

  it('skips an anchor persisted without char offsets', () => {
    const record = recordFor(base, QUOTE, 2);
    const noOffsets: AnnotationRecord =
      record.anchor === null
        ? record
        : { ...record, anchor: { ...record.anchor, charStart: null, charEnd: null } };

    const plan = planAnnotationReanchor([noOffsets], insertedBlock, NOW);

    expect(plan.updates).toEqual([]);
    expect(plan.orphans).toEqual([]);
  });
});
