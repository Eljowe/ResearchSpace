/**
 * Text normalisation with a segment map back to the original string.
 *
 * The pipeline is intentionally lossy for *matching* but lossless for
 * *locating*: every run of the normalized text records the range of original
 * characters that produced it, so a quote found in normalized space can be
 * projected back onto the raw PDF text without splitting a ligature or an
 * expanded compatibility form.
 *
 * Handled: NFKC, ligatures, soft hyphens, hyphens broken across line breaks,
 * whitespace collapse/trim, curly quotes, dashes and ellipses.
 */

export interface MappingSegment {
  normStart: number;
  normEnd: number;
  origStart: number;
  origEnd: number;
}

export interface NormalizedText {
  norm: string;
  /** Each produced normalised run and the original run it came from. */
  segments: MappingSegment[];
}

const LIGATURES: Record<string, string> = {
  '\uFB00': 'ff',
  '\uFB01': 'fi',
  '\uFB02': 'fl',
  '\uFB03': 'ffi',
  '\uFB04': 'ffl',
  '\uFB05': 'st',
  '\uFB06': 'st',
};

const SMART_QUOTES: Record<string, string> = {
  '\u2018': "'",
  '\u2019': "'",
  '\u201A': "'",
  '\u201B': "'",
  '\u2032': "'",
  '\u201C': '"',
  '\u201D': '"',
  '\u201E': '"',
  '\u201F': '"',
  '\u2033': '"',
  '\u00AB': '"',
  '\u00BB': '"',
};

const DASHES = new Set([
  '\u2010',
  '\u2011',
  '\u2012',
  '\u2013',
  '\u2014',
  '\u2015',
  '\u2212',
  '\uFE58',
  '\uFE63',
  '\uFF0D',
]);

/** Invisible characters that only ever get in the way of a match. */
const REMOVED = new Set(['\u00AD', '\u200B', '\u200C', '\u200D', '\u2060', '\uFEFF']);

const SPACE_CHARS = new Set(['\u00A0', '\u2007', '\u202F', '\u3000']);

const MARK_RE = /^\p{M}$/u;
const WS_RE = /\s/;

function expandSingle(ch: string): string {
  const ligature = LIGATURES[ch];
  if (ligature !== undefined) return ligature;

  const quote = SMART_QUOTES[ch];
  if (quote !== undefined) return quote;

  if (DASHES.has(ch)) return '-';
  if (ch === '\u2026') return '...';
  if (SPACE_CHARS.has(ch)) return ' ';
  if (REMOVED.has(ch)) return '';

  return ch.normalize('NFKC');
}

/**
 * Expand one user-perceived character (base + combining marks) into its
 * normalized replacement. NFKC is applied per cluster so that decomposed
 * accents compose without destroying per-character offsets.
 */
function expandCluster(cluster: string): string {
  if (cluster.length === 1) return expandSingle(cluster);

  let out = '';
  for (const ch of cluster.normalize('NFKC')) out += expandSingle(ch);
  return out;
}

/**
 * Hyphen / soft hyphen followed by a line break is a typesetting artefact:
 * "atten-\ntion" must read as "attention" and "atten\u00ADtion" likewise.
 * Returns the index to resume from, or -1 when this is a real hyphen.
 */
function skipBrokenLine(input: string, index: number): number {
  const len = input.length;
  let j = index + 1;
  while (j < len) {
    const c = input.charAt(j);
    if (c === ' ' || c === '\t' || c === '\r') j += 1;
    else break;
  }
  if (j >= len || input.charAt(j) !== '\n') return -1;

  let k = j + 1;
  while (k < len) {
    const c = input.charAt(k);
    if (c === ' ' || c === '\t') k += 1;
    else break;
  }
  return k;
}

interface Piece {
  value: string;
  origStart: number;
  origEnd: number;
}

function expandPieces(raw: string): Piece[] {
  const pieces: Piece[] = [];
  const len = raw.length;
  let i = 0;

  while (i < len) {
    const ch = raw.charAt(i);

    if (ch === '-' || ch === '\u00AD' || ch === '\u2010') {
      const resume = skipBrokenLine(raw, i);
      if (resume !== -1) {
        i = resume;
        continue;
      }
    }

    // Consume one code point (not one UTF-16 unit) with its trailing combining
    // marks: an astral character split into its surrogates would not fold
    // under NFKC, and its segment would cover only half the pair.
    const codePoint = raw.codePointAt(i);
    if (codePoint === undefined) break;
    let cluster = String.fromCodePoint(codePoint);
    let next = i + cluster.length;
    while (next < len && MARK_RE.test(raw.charAt(next))) {
      cluster += raw.charAt(next);
      next += 1;
    }

    for (const out of expandCluster(cluster)) {
      pieces.push({ value: out, origStart: i, origEnd: next });
    }
    i = next;
  }

  return pieces;
}

export function normalize(raw: string): NormalizedText {
  const normParts: string[] = [];
  const segments: MappingSegment[] = [];
  let normLength = 0;
  let pending: Piece | null = null;

  const flushSpace = (): void => {
    if (pending === null) return;
    // Leading whitespace is trimmed; only emit between runs of text.
    if (normLength > 0) {
      normParts.push(' ');
      segments.push({
        normStart: normLength,
        normEnd: normLength + 1,
        origStart: pending.origStart,
        origEnd: pending.origEnd,
      });
      normLength += 1;
    }
    pending = null;
  };

  for (const piece of expandPieces(raw)) {
    if (WS_RE.test(piece.value)) {
      if (pending === null) {
        pending = { ...piece };
      } else {
        pending.origStart = Math.min(pending.origStart, piece.origStart);
        pending.origEnd = Math.max(pending.origEnd, piece.origEnd);
      }
      continue;
    }

    flushSpace();
    normParts.push(piece.value);
    segments.push({
      normStart: normLength,
      normEnd: normLength + piece.value.length,
      origStart: piece.origStart,
      origEnd: piece.origEnd,
    });
    normLength += piece.value.length;
  }

  // A trailing pending whitespace run is trimmed and never flushed.
  return { norm: normParts.join(''), segments };
}

/**
 * Map a range in normalized text back to the union of original ranges it
 * covers. Segments are sorted and non-overlapping in normalized space; a range
 * that touches part of a segment expands to that whole segment so a ligature
 * or expanded form is never split.
 */
export function origRangeFor(
  range: { start: number; end: number },
  segments: MappingSegment[],
): { start: number; end: number } {
  const { start, end } = range;
  if (segments.length === 0 || end <= start) return { start, end };

  // First segment whose normalized end lies after the range start.
  let lo = 0;
  let hi = segments.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const segment = segments[mid];
    if (segment !== undefined && segment.normEnd <= start) lo = mid + 1;
    else hi = mid;
  }

  let origStart = Number.POSITIVE_INFINITY;
  let origEnd = Number.NEGATIVE_INFINITY;
  let found = false;

  for (let index = lo; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment === undefined || segment.normStart >= end) break;
    if (segment.normEnd <= start) continue;
    found = true;
    if (segment.origStart < origStart) origStart = segment.origStart;
    if (segment.origEnd > origEnd) origEnd = segment.origEnd;
  }

  return found ? { start: origStart, end: origEnd } : { start, end };
}
