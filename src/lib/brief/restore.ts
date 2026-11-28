/**
 * The restore decision for a paper's stored brief (TASK BL-BRIEF-13).
 *
 * The reader reopens the newest brief a source has. A stored brief that no
 * longer matches the current text or prompt family is still shown: it is the
 * record the reader paid for, and dropping it would replace a full brief with
 * an empty pane. The pane marks it as outdated instead, offers a whole-brief
 * regenerate, and refuses to merge a regenerated section into the old record.
 *
 * Pure and synchronous; the reader passes the store's newest record and the
 * prompt versions this build writes.
 */

import type { BriefRecord } from '../db/types';

/** What a stored brief must match to count as current. */
export interface BriefRestoreIdentity {
  /** Hash of the text and abstract this open produced. */
  contentHash: string;
  /**
   * Prompt versions this build can write (`brief@N`, `brief-local@N`,
   * `brief-long@N`). A record under any other version predates the prompts.
   */
  promptVersions: readonly string[];
}

/**
 * `none` when the source has no stored brief; `current` when it matches the
 * text and a current prompt family; `outdated` otherwise, with the record the
 * reader should show read-only.
 */
export type BriefRestoreSelection =
  | { status: 'none' }
  | { status: 'current'; record: BriefRecord }
  | { status: 'outdated'; record: BriefRecord };

/**
 * Classifies the newest stored brief for a source. `record` is the store's
 * keyless `load` result (newest first), so an outdated answer is already the
 * newest brief the source has.
 */
export function selectStoredBriefForRestore(
  record: BriefRecord | null,
  identity: BriefRestoreIdentity,
): BriefRestoreSelection {
  if (record === null) return { status: 'none' };

  const matchesText = record.contentHash === identity.contentHash;
  const matchesPrompt = identity.promptVersions.includes(record.promptVersion);
  return {
    status: matchesText && matchesPrompt ? 'current' : 'outdated',
    record,
  };
}
