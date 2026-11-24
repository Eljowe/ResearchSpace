/**
 * The one-click "add the brief's tags to this paper" decision (TASKS M1-04).
 *
 * Kept pure so the pane only performs I/O: the current library tags and the
 * brief's chips go in, and the outcome says whether to write, why nothing was
 * written, or that the cap blocked the union.
 */

import { planTagsToAdd } from '../../lib/tags';

export type BriefTagOutcome =
  { kind: 'add'; tags: string[]; added: string[] } | { kind: 'duplicate' } | { kind: 'limit' };

/**
 * Decides what `Add to library tags` should do.
 *
 * `duplicate` covers an empty chip list as well as a paper that already carries
 * every chip, so the pane can offer the action without a special empty case.
 * Tags are compared case-insensitively and the union respects `TAG_LIMIT`.
 */
export function briefTagAction(
  current: readonly string[],
  chips: readonly { tag: string }[],
): BriefTagOutcome {
  const planned = planTagsToAdd(
    current,
    chips.map((chip) => chip.tag),
  );

  if (planned.outcome === 'duplicate') return { kind: 'duplicate' };
  if (planned.outcome === 'limit') return { kind: 'limit' };

  return { kind: 'add', tags: planned.tags, added: planned.added };
}
