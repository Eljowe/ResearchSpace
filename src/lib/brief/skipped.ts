/**
 * The per-section runner drops a section that fails validation twice, rather
 * than failing the whole brief. These entries are the cost of that choice: the
 * brief carries no claim from that section, and the reader must be told so.
 *
 * Pure, synchronous and allocation-light, like `truncation.ts`: the pipeline
 * stores the entries and the pane describes them.
 */

import type { BriefSkippedSection } from './schema';

export interface SkippedDescription {
  /** Number of dropped sections; 0 renders no notice. */
  count: number;
  /** Reader-facing sentence; empty when nothing was dropped. */
  line: string;
  /** Display names used in the line, in input order. */
  names: string[];
}

/** At most this many section names are spelled out before "and N more". */
const MAX_SHOWN_NAMES = 3;

function labelFor(
  entry: BriefSkippedSection,
  labels: Readonly<Record<string, string>> | undefined,
): string {
  const label = labels?.[entry.sectionId]?.trim();
  return label !== undefined && label.length > 0 ? label : entry.sectionId;
}

/**
 * Describe a skipped list. Nothing dropped yields `count: 0` and an empty line,
 * so a caller can render the notice only when `count > 0`. One dropped section
 * gets its name; several get the count and up to three names, then "and N more".
 */
export function describeSkipped(
  entries: readonly BriefSkippedSection[],
  labels?: Readonly<Record<string, string>>,
): SkippedDescription {
  if (entries.length === 0) return { count: 0, line: '', names: [] };

  const names = entries.slice(0, MAX_SHOWN_NAMES).map((entry) => labelFor(entry, labels));

  if (entries.length === 1) {
    const entry = entries[0];
    if (entry === undefined) return { count: 0, line: '', names: [] };
    const name = names[0] ?? entry.sectionId;
    return {
      count: 1,
      line: `${name} could not be summarised; this brief has no claims from it.`,
      names,
    };
  }

  const remaining = entries.length - names.length;
  const shown = names.join(', ');
  const more = remaining > 0 ? ` and ${remaining} more` : '';
  return {
    count: entries.length,
    line: `${entries.length} sections could not be summarised: ${shown}${more}.`,
    names,
  };
}
