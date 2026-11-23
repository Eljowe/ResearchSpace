/**
 * The verbatim-quote bounds, shared by the brief contract and the anchor
 * resolver.
 *
 * `src/lib/brief/schema.ts` rejects a quote outside these bounds, and
 * `src/lib/anchor/resolve.ts` uses the maxima as its backstop, so a quote that
 * validates can always be resolved. They live here, rather than in either
 * module, so the two can never drift apart: `anchor` stays free of the `brief`
 * module (and its zod dependency) and `brief` re-exports the same values.
 */

export const QUOTE_MIN_WORDS = 6;
export const QUOTE_MAX_WORDS = 60;
export const QUOTE_MIN_CHARS = 6;
export const QUOTE_MAX_CHARS = 500;
