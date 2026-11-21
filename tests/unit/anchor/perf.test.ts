import { describe, expect, it } from 'vitest';
import { buildDocIndex } from '../../../src/lib/anchor/docIndex';
import { resolveQuote } from '../../../src/lib/anchor/resolve';
import { layoutForSentences } from './helpers';

const VOCAB = [
  'routing',
  'sparse',
  'expert',
  'token',
  'model',
  'encoder',
  'decoder',
  'training',
  'stability',
  'capacity',
  'gradient',
  'layer',
  'attention',
  'benchmark',
  'evaluation',
  'dataset',
  'sequence',
  'parameter',
  'compute',
  'latency',
] as const;

const SENTENCE_COUNT = 1300;

/** Deterministic generator; the perf case must not depend on Math.random. */
function linearCongruential(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function syntheticSentences(): string[] {
  const random = linearCongruential(20050101);
  const sentences: string[] = [];
  for (let index = 0; index < SENTENCE_COUNT; index += 1) {
    const words: string[] = [`s${index}`];
    for (let word = 0; word < 14; word += 1) {
      const pick = VOCAB[Math.floor(random() * VOCAB.length)];
      words.push(pick ?? 'word');
    }
    sentences.push(`${words.join(' ')}.`);
  }
  return sentences;
}

function mutateWord(sentence: string, position: number): string {
  const words = sentence.split(' ');
  const original = words[position];
  if (original === undefined) return sentence;
  words[position] = 'z'.repeat(original.length);
  return words.join(' ');
}

function percentile(sorted: number[], fraction: number): number {
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1);
  return Math.max(0, sorted[index] ?? 0);
}

describe('resolveQuote performance', () => {
  it('resolves 100 quotes against a ~150 KB synthetic document under 300 ms p95', () => {
    const sentences = syntheticSentences();
    const docText = sentences.join(' ');
    const layout = layoutForSentences(sentences, { perPage: 50, fontSize: 9 });

    expect(docText.length).toBeGreaterThan(140_000);
    const doc = buildDocIndex({ docText, layout });

    const exactQuotes: string[] = [];
    for (let index = 0; index < 50; index += 1) {
      const sentence = sentences[index * 23];
      if (sentence !== undefined) exactQuotes.push(sentence);
    }

    const fuzzyQuotes: string[] = [];
    for (let index = 0; index < 30; index += 1) {
      const sentence = sentences[index * 31 + 1];
      if (sentence !== undefined) fuzzyQuotes.push(mutateWord(sentence, 6));
    }

    const missingQuotes: string[] = [];
    for (let index = 0; index < 20; index += 1) {
      missingQuotes.push(`unmatched phrase number ${index} about unrelated topics entirely`);
    }

    const quotes = [...exactQuotes, ...fuzzyQuotes, ...missingQuotes];
    const timings: number[] = [];
    let exactHits = 0;
    let fuzzyHits = 0;
    let missingHits = 0;

    for (let index = 0; index < quotes.length; index += 1) {
      const quote = quotes[index];
      if (quote === undefined) continue;
      const started = performance.now();
      const match = resolveQuote(doc, quote);
      timings.push(performance.now() - started);

      if (index < exactQuotes.length) {
        if (match?.method === 'exact') exactHits += 1;
      } else if (index < exactQuotes.length + fuzzyQuotes.length) {
        if (match?.method === 'fuzzy') fuzzyHits += 1;
      } else if (match === null) {
        missingHits += 1;
      }
    }

    const sorted = [...timings].sort((a, b) => a - b);
    const p50 = percentile(sorted, 0.5);
    const p95 = percentile(sorted, 0.95);
    const worst = sorted[sorted.length - 1] ?? 0;
    console.log(
      `[anchor perf] doc=${(docText.length / 1024).toFixed(1)} KB quotes=${timings.length} ` +
        `p50=${p50.toFixed(2)} ms p95=${p95.toFixed(2)} ms max=${worst.toFixed(2)} ms`,
    );

    expect(exactHits).toBe(exactQuotes.length);
    expect(fuzzyHits).toBe(fuzzyQuotes.length);
    expect(missingHits).toBe(missingQuotes.length);
    expect(timings).toHaveLength(100);
    expect(p95).toBeLessThan(300);
  });
});
