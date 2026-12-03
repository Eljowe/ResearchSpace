/**
 * Per-paper drafts that outlive a selection change.
 *
 * The inspector is remounted for every selected paper, so an unsaved edit was
 * lost the moment the selection moved or was cleared. The page keeps one draft
 * per source id in a ref-backed map; each record remembers the saved data it was
 * begun from, so a draft is only handed back while the saved data has not moved
 * underneath it. A record whose saved base changed is dropped rather than shown
 * over newer saved data (a save from the reader, a merge, another window).
 */

export interface DraftRecord<T> {
  /** Fingerprint of the saved data the draft was written against. */
  base: string;
  value: T;
}

/** A stable fingerprint for "the saved data this draft started from". */
export function draftBase(value: unknown): string {
  return JSON.stringify(value);
}

/**
 * Identity of a metadata form's saved data: the paper plus a fingerprint of the
 * CSL it opened with. The inspector stays mounted while only the saved CSL
 * changes (a save elsewhere, a merge, a newer version from the reader), so the
 * form compares this key to notice the saved data moved underneath it; a draft
 * written afterwards must never be re-based onto that newer data.
 */
export function metadataFormKey(sourceId: string, csl: unknown): string {
  return `${sourceId}\u0000${draftBase(csl)}`;
}

/** The draft for one source, but only while its saved base still matches. */
export function readDraft<T>(
  records: ReadonlyMap<string, DraftRecord<T>>,
  sourceId: string,
  base: string,
): T | undefined {
  const record = records.get(sourceId);
  if (record === undefined || record.base !== base) return undefined;
  return record.value;
}

/** Records the draft; a record left behind against older data is replaced. */
export function writeDraft<T>(
  records: Map<string, DraftRecord<T>>,
  sourceId: string,
  base: string,
  value: T,
): void {
  records.set(sourceId, { base, value });
}

/** Drops the draft, after a save or a delete. */
export function clearDraft(records: Map<string, unknown>, sourceId: string): void {
  records.delete(sourceId);
}
