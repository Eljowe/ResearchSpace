/**
 * Pure grouping for the note editor's backlinks panel (TASKS M3-06).
 *
 * `note_refs` rows are per paper and passage. The panel shows one row per
 * paper, with how many references the note makes to it and how many of those
 * are passages, so a note with three markers for one paper does not read as
 * three papers. The first passage ref is kept for the reader deep link.
 */

import type { NoteRefRecord } from '../../services/contracts';
import type { CitationSource } from './citationPickerModel';

/** One paper the note links to, with its reference counts. */
export interface NoteBacklinkGroup {
  sourceId: string;
  /** The key the note cites, stored in the ref row. */
  citeKey: string;
  title: string;
  authors: readonly string[];
  year: number | null;
  /** Plain citations and passages together. */
  refCount: number;
  /** Refs that carry a locator, page or anchor. */
  passageCount: number;
  /** The first passage ref, used to open the reader at that passage. */
  passageRefId: string | null;
}

/** A ref is a passage once it claims a locator, page or resolved anchor. */
function isPassageRef(ref: NoteRefRecord): boolean {
  return ref.locator !== null || ref.page !== null || ref.anchorId !== null || ref.quote !== null;
}

/**
 * Groups refs by paper in first-appearance order.
 *
 * Library metadata fills the title, authors and year; a ref whose source is
 * missing from the current list keeps the cite key as its label rather than
 * showing an empty row.
 */
export function groupNoteBacklinks(
  refs: readonly NoteRefRecord[],
  sources: readonly CitationSource[],
): NoteBacklinkGroup[] {
  const sourceById = new Map(sources.map((source) => [source.id, source]));
  const groups = new Map<string, NoteBacklinkGroup>();

  for (const ref of refs) {
    let group = groups.get(ref.sourceId);
    if (group === undefined) {
      const source = sourceById.get(ref.sourceId);
      group = {
        sourceId: ref.sourceId,
        citeKey: source?.citeKey ?? ref.citeKey,
        title: source?.title ?? ref.citeKey,
        authors: source?.authors ?? [],
        year: source?.year ?? null,
        refCount: 0,
        passageCount: 0,
        passageRefId: null,
      };
      groups.set(ref.sourceId, group);
    }

    group.refCount += 1;
    if (isPassageRef(ref)) {
      group.passageCount += 1;
      if (group.passageRefId === null) group.passageRefId = ref.id;
    }
  }

  return [...groups.values()];
}
