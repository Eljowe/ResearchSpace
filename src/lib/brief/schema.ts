/**
 * The brief contract. Every brief crosses an LLM boundary, so it is parsed
 * with these schemas before anything is stored or rendered.
 *
 * Rules encoded here are mirrored in `prompts/brief.v3.md` and enforced again
 * by `validateBriefCandidate`:
 * - a claim carries one or more quotes, each a verbatim span of 6-35 words
 *   and 6-300 characters (longer quotes are rejected, never truncated),
 * - claim ids are unique across the whole brief,
 * - `tldr` is at most 60 words, a section summary at most 80,
 * - at most 8 terms and 5 open questions.
 */

import { z } from 'zod';
import { wordCount } from '../text/sentences';

export const CLAIM_KINDS = ['method', 'result', 'claim', 'limitation'] as const;

/** Quote bounds, mirrored in the prompt and by the anchor resolver. */
export const QUOTE_MIN_WORDS = 6;
export const QUOTE_MAX_WORDS = 35;
export const QUOTE_MIN_CHARS = 6;
export const QUOTE_MAX_CHARS = 300;

export const TLDR_MAX_WORDS = 60;
export const SUMMARY_MAX_WORDS = 80;
export const MAX_TERMS = 8;
export const MAX_OPEN_QUESTIONS = 5;
export const MAX_QUOTES_PER_CLAIM = 3;

const BRIEF_QUOTE_CODE = 'E_BRIEF_QUOTE';

export const claimKindSchema = z.enum(CLAIM_KINDS);

function boundedWords(max: number, label: string) {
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
});

export const briefSectionSchema = z.object({
  sectionId: z.string().min(1),
  summary: boundedWords(SUMMARY_MAX_WORDS, 'section summary'),
  claims: z.array(claimSchema),
});

export const termSchema = z.object({
  term: z.string().min(1),
  definition: z.string().optional(),
});

export const briefSchema = z
  .object({
    tldr: boundedWords(TLDR_MAX_WORDS, 'tldr').min(1),
    sections: z.array(briefSectionSchema).min(1),
    terms: z.array(termSchema).max(MAX_TERMS),
    openQuestions: z.array(z.string()).max(MAX_OPEN_QUESTIONS),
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
  });

export type ClaimKind = z.infer<typeof claimKindSchema>;
export type ClaimQuote = z.infer<typeof claimQuoteSchema>;
export type Claim = z.infer<typeof claimSchema>;
export type BriefSection = z.infer<typeof briefSectionSchema>;
export type BriefTerm = z.infer<typeof termSchema>;
export type Brief = z.infer<typeof briefSchema>;
