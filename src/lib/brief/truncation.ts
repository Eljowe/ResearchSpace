/**
 * What the prompt actually sent for a section that exceeded its character cap.
 *
 * The prompt cuts an over-budget section in the middle and marks the cut with
 * `[truncated]`; the model never sees the omitted text. These entries record the
 * cost of that cut in characters (the marker is not counted), so the reader can
 * say how much of each section was seen. Pure, synchronous and allocation-light:
 * the prompt builder and the pane both call it.
 */

/** One cut section: how many characters were sent of how many the section has. */
export interface TruncationEntry {
  sectionId: string;
  /** Characters the prompt showed: head + tail, excluding the marker. */
  charsSent: number;
  /** Characters the section holds in the extracted text. */
  charsTotal: number;
}

export interface TruncationDescription {
  /** Number of cut sections; 0 renders no notice. */
  count: number;
  /** Reader-facing sentence; empty when nothing was cut. */
  line: string;
  /** Display names used in the line, in input order. */
  names: string[];
}

/** At most this many section names are spelled out before "and N more". */
const MAX_SHOWN_NAMES = 3;

function labelFor(
  entry: TruncationEntry,
  labels: Readonly<Record<string, string>> | undefined,
): string {
  const label = labels?.[entry.sectionId]?.trim();
  return label !== undefined && label.length > 0 ? label : entry.sectionId;
}

/**
 * Describe a truncation list. Nothing cut yields `count: 0` and an empty line,
 * so a caller can render the notice only when `count > 0`. One cut section gets
 * its name and both counts; several get the count and up to three names, then
 * "and N more".
 */
export function describeTruncation(
  entries: readonly TruncationEntry[],
  labels?: Readonly<Record<string, string>>,
): TruncationDescription {
  if (entries.length === 0) return { count: 0, line: '', names: [] };

  const names = entries.slice(0, MAX_SHOWN_NAMES).map((entry) => labelFor(entry, labels));

  if (entries.length === 1) {
    const entry = entries[0];
    if (entry === undefined) return { count: 0, line: '', names: [] };
    const name = names[0] ?? entry.sectionId;
    return {
      count: 1,
      line: `${name} was cut: ${entry.charsSent} of ${entry.charsTotal} characters sent.`,
      names,
    };
  }

  const remaining = entries.length - names.length;
  const shown = names.join(', ');
  const more = remaining > 0 ? ` and ${remaining} more` : '';
  return {
    count: entries.length,
    line: `${entries.length} sections were cut: ${shown}${more}.`,
    names,
  };
}
