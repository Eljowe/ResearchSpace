/**
 * Sentence splitting shared by the mock summariser and the reader stub.
 * Deliberately simple: split after terminal punctuation followed by
 * whitespace (so "1.25" or "e.g." inside a sentence stay intact).
 */
export function splitSentences(text: string): string[] {
  return text
    .replace(/\s+/g, ' ')
    .trim()
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);
}

/** Split a quote sentence into tokens, ignoring punctuation. */
export function wordCount(text: string): number {
  const matches = text.match(/[\p{L}\p{N}][\p{L}\p{N}'_-]*/gu);
  return matches === null ? 0 : matches.length;
}

export function truncateWords(text: string, limit: number): string {
  const words = text.trim().split(/\s+/);
  if (words.length <= limit) return text.trim();
  return `${words.slice(0, limit).join(' ')}…`;
}
