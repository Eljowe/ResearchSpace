/**
 * The brief contract. Every brief crosses an LLM boundary, so it is parsed
 * with these schemas before anything is stored or rendered.
 *
 * Rules encoded here are mirrored in `prompts/brief.v5.md` and enforced again
 * by `validateBriefCandidate`:
 * - a claim carries one or more quotes, each a verbatim span of 6-60 words
 *   and 6-500 characters (longer quotes are rejected, never truncated),
 * - claim ids are unique across the whole brief,
 * - `tldr` is at most 60 words, a section summary at most 80,
 * - at most 8 terms and 5 open questions,
 * - the v4 additions (`overview`, `tags`, and a result claim's
 *   `metric`/`value`/`comparison`) are optional, so a brief stored under
 *   brief@3 still parses unchanged.
 */

import { z } from 'zod';
import {
  QUOTE_MAX_CHARS,
  QUOTE_MAX_WORDS,
  QUOTE_MIN_CHARS,
  QUOTE_MIN_WORDS,
} from '../text/quoteBounds';
import { wordCount } from '../text/sentences';

export const CLAIM_KINDS = ['method', 'result', 'claim', 'limitation'] as const;

/**
 * Quote bounds, mirrored in the prompt and by the anchor resolver. Defined in
 * `../text/quoteBounds` so the resolver enforces the same numbers.
 */
export { QUOTE_MAX_CHARS, QUOTE_MAX_WORDS, QUOTE_MIN_CHARS, QUOTE_MIN_WORDS };

export const TLDR_MAX_WORDS = 60;
export const SUMMARY_MAX_WORDS = 80;
export const OVERVIEW_MAX_WORDS = 40;
export const MAX_TERMS = 8;
export const MAX_TAGS = 8;
export const MAX_OPEN_QUESTIONS = 5;
export const MAX_QUOTES_PER_CLAIM = 3;

/** App-written repair notes kept on a brief body; see `salvage.ts`. */
export const MAX_BRIEF_WARNINGS = 16;

/** Character caps for the optional numbers a `result` claim may carry. */
export const METRIC_MAX_CHARS = 60;
export const VALUE_MAX_CHARS = 40;
export const COMPARISON_MAX_CHARS = 60;

/**
 * Closed study-type list. `tags` may reuse a value from here; anything else in
 * `tags` must be copied from the title or abstract (checked by the validator).
 */
export const STUDY_TYPES = [
  'empirical',
  'theoretical',
  'system',
  'dataset',
  'benchmark',
  'survey',
  'meta-analysis',
  'replication',
  'negative-result',
  'position',
  'other',
] as const;

const BRIEF_QUOTE_CODE = 'E_BRIEF_QUOTE';

export const claimKindSchema = z.enum(CLAIM_KINDS);
export const studyTypeSchema = z.enum(STUDY_TYPES);

/**
 * A string capped at `max` words, counted with the validator's own `wordCount`.
 * Exported so the per-section (`brief-long@1`) schema reuses the same rule.
 */
export function boundedWords(max: number, label: string) {
  return z.string().superRefine((text, ctx) => {
    const words = wordCount(text);
    if (words > max) {
      ctx.addIssue({
        code: 'custom',
        message: `${label} must be at most ${max} words (got ${words})`,
      });
    }
  });
}

/**
 * A verbatim quote. Both bounds are checked so the retry message can name the
 * exact rule that failed; the anchor resolver relies on the same limits.
 */
export const claimQuoteTextSchema = z.string().superRefine((text, ctx) => {
  const words = wordCount(text);
  if (words < QUOTE_MIN_WORDS || words > QUOTE_MAX_WORDS) {
    ctx.addIssue({
      code: 'custom',
      message: `quote must be ${QUOTE_MIN_WORDS}-${QUOTE_MAX_WORDS} words (got ${words})`,
      params: { briefCode: BRIEF_QUOTE_CODE },
    });
  }
  if (text.length < QUOTE_MIN_CHARS || text.length > QUOTE_MAX_CHARS) {
    ctx.addIssue({
      code: 'custom',
      message: `quote must be ${QUOTE_MIN_CHARS}-${QUOTE_MAX_CHARS} characters (got ${text.length})`,
      params: { briefCode: BRIEF_QUOTE_CODE },
    });
  }
});

export const claimQuoteSchema = z.object({
  /** Verbatim source text; the anchor resolver must be able to find it. */
  text: claimQuoteTextSchema,
  /** Ranking hint only; never evidence and never trusted as an offset. */
  page: z.number().int().positive().optional(),
});

export const claimSchema = z.object({
  id: z.string().min(1),
  text: z.string().min(1),
  kind: claimKindSchema,
  quotes: z.array(claimQuoteSchema).min(1).max(MAX_QUOTES_PER_CLAIM),
  /** v4: the measured quantity, copied from the quote. Optional. */
  metric: z.string().min(1).max(METRIC_MAX_CHARS).optional(),
  /** v4: the reported figure, copied from the quote. Optional. */
  value: z.string().min(1).max(VALUE_MAX_CHARS).optional(),
  /** v4: the baseline the figure is compared with. Optional. */
  comparison: z.string().min(1).max(COMPARISON_MAX_CHARS).optional(),
});

/**
 * v4 paper-level overview. Only `contribution` is required; the other fields
 * are optional and may be `null` when the paper does not state them. The whole
 * object is optional on the brief, so brief@3 briefs stay valid.
 */
export const overviewSchema = z.object({
  contribution: boundedWords(OVERVIEW_MAX_WORDS, 'overview contribution').min(1),
  researchQuestion: boundedWords(OVERVIEW_MAX_WORDS, 'overview research question')
    .nullable()
    .optional(),
  studyType: studyTypeSchema.optional(),
  dataAndSetting: boundedWords(OVERVIEW_MAX_WORDS, 'overview data and setting')
    .nullable()
    .optional(),
});

/** v4 tags: a study type or a verbatim term from the title or abstract. */
export const tagSchema = z.string().trim().min(1).max(60);

export const briefSectionSchema = z.object({
  sectionId: z.string().min(1),
  summary: boundedWords(SUMMARY_MAX_WORDS, 'section summary'),
  /**
   * Defaults to `[]` so a model that omits the key for a section with nothing
   * quotable still produces a valid brief. After parsing the field is always a
   * required array, so every `BriefSection` consumer can iterate it directly.
   */
  claims: z.array(claimSchema).default([]),
});

/**
 * One section whose prompt text was cut. Counts only, never text: a stored
 * brief can say how much the model saw without carrying the omitted paper body.
 */
export const truncationEntrySchema = z
  .object({
    sectionId: z.string().min(1),
    charsSent: z.number().int().nonnegative(),
    charsTotal: z.number().int().positive(),
  })
  .refine((entry) => entry.charsSent <= entry.charsTotal, {
    message: 'charsSent must not exceed charsTotal',
    path: ['charsSent'],
  });

/**
 * One section the per-section runner dropped after two failed attempts. Ids and
 * codes only: the section is absent from `sections` by construction, and its
 * text never reaches the stored brief.
 */
export const skippedSectionSchema = z.object({
  sectionId: z.string().min(1),
  code: z.string().min(1),
});

export const termSchema = z.object({
  term: z.string().min(1),
  definition: z.string().optional(),
});

export const briefSchema = z
  .object({
    tldr: boundedWords(TLDR_MAX_WORDS, 'tldr').min(1),
    /** v4, optional so a brief@3 row still parses. */
    overview: overviewSchema.optional(),
    sections: z.array(briefSectionSchema).min(1),
    /** v4, optional so a brief@3 row still parses. */
    tags: z.array(tagSchema).max(MAX_TAGS).optional(),
    terms: z.array(termSchema).max(MAX_TERMS),
    openQuestions: z.array(z.string()).max(MAX_OPEN_QUESTIONS),
    /**
     * App-written input accounting: one entry per over-budget section. Absent
     * in a stored brief from before the field existed, so it defaults to `[]`
     * instead of rejecting an older `brief@4` / `brief-local@1` body.
     */
    truncation: z.array(truncationEntrySchema).default([]),
    /**
     * App-written fingerprint of the prompt's title, authors and year. Those
     * are prompt inputs that `contentHash` does not cover (the hash sees the
     * document text, section ranges and abstract), so a library metadata edit
     * does not change the cache key. The reader compares this value with the
     * paper's current details and flags a brief written from older ones.
     * Optional: a brief stored before the field existed carries none and shows
     * no notice, and no cache key changes because of it.
     */
    paperFingerprint: z.string().min(1).optional(),
    /**
     * App-written record of sections the per-section runner dropped. Optional
     * so every existing `Brief` literal, and a body stored before the field
     * existed, still parses. These ids are exactly the ones absent from
     * `sections`, so no cross-field check applies.
     */
    skipped: z.array(skippedSectionSchema).max(64).optional(),
    /**
     * App-written notes about items the salvage pass widened, trimmed or
     * dropped (`salvage.ts`). Counts and section ids only, never paper text,
     * so the reader can say what the brief lost without repeating it. Optional
     * so every earlier brief and every hand-written fixture still parses.
     */
    warnings: z.array(z.string().min(1).max(300)).max(MAX_BRIEF_WARNINGS).optional(),
  })
  .superRefine((brief, ctx) => {
    const seen = new Set<string>();
    brief.sections.forEach((section, sectionIndex) => {
      section.claims.forEach((claim, claimIndex) => {
        if (seen.has(claim.id)) {
          ctx.addIssue({
            code: 'custom',
            path: ['sections', sectionIndex, 'claims', claimIndex, 'id'],
            message: `duplicate claim id "${claim.id}"`,
          });
          return;
        }
        seen.add(claim.id);
      });
    });

    const seenTruncation = new Set<string>();
    brief.truncation.forEach((entry, index) => {
      if (seenTruncation.has(entry.sectionId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['truncation', index, 'sectionId'],
          message: `duplicate truncation section "${entry.sectionId}"`,
        });
        return;
      }
      seenTruncation.add(entry.sectionId);
    });
  });

export type ClaimKind = z.infer<typeof claimKindSchema>;
export type StudyType = z.infer<typeof studyTypeSchema>;
export type ClaimQuote = z.infer<typeof claimQuoteSchema>;
export type Claim = z.infer<typeof claimSchema>;
export type BriefSection = z.infer<typeof briefSectionSchema>;
export type BriefOverview = z.infer<typeof overviewSchema>;
export type BriefTerm = z.infer<typeof termSchema>;
export type BriefTruncationEntry = z.infer<typeof truncationEntrySchema>;
export type BriefSkippedSection = z.infer<typeof skippedSectionSchema>;
export type Brief = z.infer<typeof briefSchema>;
