/**
 * Banded Levenshtein distance for anchor matching.
 *
 * The fuzzy pass compares a quote against many candidate windows; each call
 * only needs to know whether the edit distance fits an acceptance budget. The
 * band keeps work at O(len * budget) instead of O(len^2) and returns
 * `maxDistance + 1` as soon as no path can stay inside it.
 */

/** Cap that lets a call with no budget fall back to the full matrix. */
function effectiveCap(a: string, b: string, maxDistance: number | undefined): number {
  if (maxDistance === undefined || !Number.isFinite(maxDistance)) {
    return a.length + b.length;
  }
  return Math.max(0, Math.floor(maxDistance));
}

/**
 * Edit distance between `a` and `b`. With `maxDistance`, the result is
 * `maxDistance + 1` whenever the true distance exceeds it; without, the exact
 * distance is returned.
 */
export function distance(a: string, b: string, maxDistance?: number): number {
  if (a === b) return 0;

  const cap = effectiveCap(a, b, maxDistance);

  // Keep the shorter string in the columns to bound row memory.
  let left = a;
  let right = b;
  if (right.length > left.length) {
    left = b;
    right = a;
  }

  const rows = left.length;
  const cols = right.length;

  if (rows === 0) return Math.min(cols, cap + 1);
  if (cols === 0) return Math.min(rows, cap + 1);
  if (Math.abs(rows - cols) > cap) return cap + 1;

  const over = cap + 1;
  let prev = new Int32Array(cols + 1);
  let cur = new Int32Array(cols + 1);

  // Row 0 is the cost of deleting a prefix of `left`.
  for (let j = 0; j <= cols; j += 1) prev[j] = j <= cap ? j : over;

  for (let i = 1; i <= rows; i += 1) {
    cur.fill(over);
    cur[0] = i <= cap ? i : over;
    const low = Math.max(1, i - cap);
    const high = Math.min(cols, i + cap);
    const code = left.charCodeAt(i - 1);
    let rowMin = over;

    for (let j = low; j <= high; j += 1) {
      const cost = code === right.charCodeAt(j - 1) ? 0 : 1;
      const del = (prev[j] ?? over) + 1;
      const ins = (cur[j - 1] ?? over) + 1;
      const sub = (prev[j - 1] ?? over) + cost;
      let value = del < ins ? del : ins;
      if (sub < value) value = sub;
      cur[j] = value;
      if (value < rowMin) rowMin = value;
    }

    // No alignment in this row is inside the band, so the whole call cannot be.
    if (rowMin > cap) return cap + 1;

    const swap = prev;
    prev = cur;
    cur = swap;
  }

  const result = prev[cols] ?? over;
  return result > cap ? cap + 1 : result;
}

/**
 * Normalised similarity: `1 - distance / max(len(a), len(b))`. Two empty
 * strings are identical; otherwise the result lies in [0, 1].
 */
export function similarity(a: string, b: string): number {
  if (a === b) return 1;
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1;
  return 1 - distance(a, b) / maxLen;
}
