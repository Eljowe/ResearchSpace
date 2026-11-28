/**
 * The per-section (`brief-long@1`) answer contract and validator.
 *
 * One long-document call answers for exactly one section: a summary and its
 * claims, with verbatim quotes but no claim ids and no section id. The app
 * scopes claim ids to the section (`s1:c1`) in output order, the same scheme
 * the local profile uses, so the merged brief can never carry a duplicate id.
 *
 * Shape, quote and word rules come from `schema.ts`; the v4 kind and number
 * rules come from `validate.ts`. Nothing is re-implemented here, so a change to
 * the hosted rules reaches this profile too.
 */

import { z } from 'zod';
import type { SectionRole } from '../text/sections';
import { SUMMARY_MAX_WORDS, boundedWords, claimSchema, type BriefSection } from './schema';
import {
  parseJsonCandidate,
  sectionSemanticIssues,
  validationErrorsFromIssues,
  type BriefValidationError,
  type Result,
} from './validate';

/** A claim as the model may answer it: every claim field except the app-assigned id. */
export const longClaimCandidateSchema = claimSchema.omit({ id: true });

export const longSectionSchema = z.object({
  summary: boundedWords(SUMMARY_MAX_WORDS, 'section summary'),
  claims: z.array(longClaimCandidateSchema),
});

export type LongClaimCandidate = z.infer<typeof longClaimCandidateSchema>;
export type LongSectionCandidate = z.infer<typeof longSectionSchema>;

export interface ValidateLongSectionOptions {
  /** Section id the answer belongs to; claim ids are scoped to it. */
  sectionId: string;
  /**
   * Section text the prompt showed. Turns on the v4 kind and number rules for
   * this section's claims, exactly as the hosted path does for a whole brief.
   */
  groundingText?: string;
  /**
   * Detected role of this section. An `introduction` or `method` section needs
   * an explicit outcome phrase before a claim may be tagged `result`; an
   * absent role keeps the wider pre-role marker.
   */
  sectionRole?: SectionRole | undefined;
}

/**
 * Parse and validate one section answer and scope its claim ids. `raw` may be
 * the model's string or an already parsed value. All issues are collected; the
 * caller decides whether to retry.
 */
export function validateLongSection(
  raw: unknown,
  options: ValidateLongSectionOptions,
): Result<BriefSection, BriefValidationError[]> {
  const candidate =
    typeof raw === 'string' ? parseJsonCandidate(raw) : { ok: true as const, value: raw };
  if (!candidate.ok) return candidate;

  const parsed = longSectionSchema.safeParse(candidate.value);
  if (!parsed.success) {
    return { ok: false, error: validationErrorsFromIssues(parsed.error.issues) };
  }

  const section: BriefSection = {
    sectionId: options.sectionId,
    summary: parsed.data.summary,
    claims: parsed.data.claims.map((claim, index) => ({
      ...claim,
      id: `${options.sectionId}:c${index + 1}`,
    })),
  };

  const issues = sectionSemanticIssues(section, options.groundingText, options.sectionRole);
  if (issues.length > 0) return { ok: false, error: issues };
  return { ok: true, value: section };
}
