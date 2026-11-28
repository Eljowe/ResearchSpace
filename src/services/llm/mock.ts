import { similarity } from '../../lib/anchor/levenshtein';
import { claimQuoteTextSchema, QUOTE_MAX_WORDS } from '../../lib/brief/schema';
import { normalize } from '../../lib/text/normalize';
import { splitSentences, truncateWords, wordCount } from '../../lib/text/sentences';
import { TRUNCATION_MARKER } from './prompts';
import type {
  Brief,
  Claim,
  ClaimKind,
  CompletionRequest,
  CompletionResult,
  LlmProvider,
  SummariseRequest,
  TokenUsage,
} from './provider';

/**
 * Deterministic offline provider. It performs no inference: claims are
 * extracted from real sentences of the supplied text so the grounding flow
 * (quote -> anchor -> highlight) can be exercised without a model.
 */

const PICKS = [0, 2, 4, 6, 8];

const FALLBACK_SENTENCE =
  'No source text was supplied, so the mock provider has nothing to ground against.';

function uppercaseTerms(text: string): string[] {
  const seen = new Set<string>();
  for (const match of text.matchAll(/\b[A-Z][A-Z0-9]{1,}\b/g)) {
    const term = match[0];
    if (term.length >= 2) seen.add(term);
    if (seen.size >= 4) break;
  }
  return [...seen];
}

/**
 * Section-heading cues. The mock only receives rendered section bodies, but
 * exported callers (and tests) can pass a heading or id such as `methods` or
 * `limitations`.
 */
const INTRO_HINT = /\b(introduction|background|motivation|related work|preliminar\w*)\b/;
const LIMITATION_HINT = /\b(limitations?|future work|threats? to validity|open problems?)\b/;
const METHOD_HINT = /\b(methods?|methodology|approach|design|experimental setup|procedure)\b/;

/** A requirement, expectation, or desideratum is a claim even when it has numbers. */
const NORMATIVE_MARKER =
  /\b(must|should|needs? to|ha(?:ve|s) to|required to|requires?|is expected to|are expected to|ought to)\b/i;

/** Text that acknowledges what the work does not establish or leaves untested. */
const LIMITATION_MARKER =
  /\b(limitations?|future work|do(?:es)? not establish|cannot|can not|leaves? untested|remains? untested|not tested|out of scope)\b/i;

/** Explicit reported-outcome phrasing; beats method wording when both appear. */
const OUTCOME_PHRASE =
  /\b(?:we|authors)\s+(?:find|found|show|showed|observe|observed|report|reported|demonstrate|demonstrated)\b|\b(?:results?|ablations?|experiments?|evaluations?|analyses?|findings?)\s+(?:show|showed|indicate|indicated|find|found|reveal|revealed)\b|\bfound that\b/i;

/** Procedure wording: how the work was done rather than what it found. */
const METHOD_VERB =
  /\bwe\s+(?:train|trained|use|used|run|ran|evaluate|evaluated|implement|implemented|design|designed|build|built|propose|proposed|apply|applied|collect|collected|measure|measured|compute|computed|sample|sampled|split|initialize|initialise|initialized|initialised)\b/i;
const METHOD_PHRASE =
  /\b(?:our|the)\s+(?:[\w-]+\s+){0,3}(?:models?|systems?|approach|method|framework|pipeline|implementation|dataset|corpus|baselines?)\s+(?:[\w-]+\s+){0,3}(?:use|uses|employ|employs|train|trained|runs?|consists?|matches?|combines?|processes?|assigns?|selects?|sends?|merges?|varies?)\b/i;

/** A figure or unit usually means the section is reporting an outcome. */
const FIGURE =
  /\b\d+(?:[.,]\d+)?\s*(?:%|percent|percentage points?|x|×|times|billion|million|thousand)\b|\b\d{2,}\b/i;
const COMPARISON =
  /\b(?:compared (?:with|to)|higher than|lower than|more than|fewer than|less than|better than|worse than|outperforms?|outperformed)\b/i;

/**
 * brief@3 claim-kind classifier for the deterministic providers. It is a
 * conservative approximation of `prompts/brief.v3.md`: requirements are never
 * results, explicit outcome phrasing wins over method wording, and anything
 * ambiguous falls back to `claim`. The real providers are unaffected; this only
 * keeps offline fixtures from teaching the opposite taxonomy.
 */
export function classifyMockKind(sentence: string, sectionHint?: string): ClaimKind {
  const hint = sectionHint?.toLowerCase() ?? '';

  if (hint.length > 0) {
    // Introduction, background and motivation never promote a sentence to result.
    if (INTRO_HINT.test(hint)) return 'claim';
    if (LIMITATION_HINT.test(hint)) return 'limitation';
  }

  if (NORMATIVE_MARKER.test(sentence)) return 'claim';
  if (LIMITATION_MARKER.test(sentence)) return 'limitation';
  if (hint.length > 0 && METHOD_HINT.test(hint)) return 'method';
  if (OUTCOME_PHRASE.test(sentence)) return 'result';
  if (METHOD_VERB.test(sentence) || METHOD_PHRASE.test(sentence)) return 'method';
  if (FIGURE.test(sentence) || COMPARISON.test(sentence)) return 'result';

  return 'claim';
}

export function buildMockBrief(request: SummariseRequest): Brief {
  const sentences = splitSentences(request.text);
  const picked: string[] = [];

  for (const index of PICKS) {
    const sentence = sentences[index];
    if (sentence !== undefined) picked.push(sentence);
  }

  const quotes = picked.length >= 2 ? picked : sentences.slice(0, 4);
  if (quotes.length === 0) quotes.push(FALLBACK_SENTENCE);

  const claims: Claim[] = quotes.map((quote, index) => ({
    id: `c${index + 1}`,
    text: quote.replace(/[.!?]+$/, ''),
    kind: classifyMockKind(quote),
    quotes: [{ text: quote, page: 1 }],
  }));

  const splitAt = Math.max(1, Math.ceil(claims.length / 2));
  const first = claims.slice(0, splitAt);
  const second = claims.slice(splitAt);

  const terms = uppercaseTerms(request.text);
  const tldr =
    `Mock brief for “${request.title}”. Claims are verbatim sentences extracted offline ` +
    `from the document, so every quote can be resolved back to its source position.`;

  return {
    tldr,
    truncation: [],
    sections: [
      {
        sectionId: 'findings',
        summary: 'The statements below are quoted directly from the paper.',
        claims: first,
      },
      ...(second.length > 0
        ? [
            {
              sectionId: 'details',
              summary: 'Supporting detail, also grounded in the source text.',
              claims: second,
            },
          ]
        : []),
    ],
    terms:
      terms.length > 0
        ? terms.map((term) => ({ term }))
        : [
            {
              term: 'mock provider',
              definition: 'Deterministic offline fixture; no model is called.',
            },
          ],
    openQuestions: [
      'How does routing behaviour change at model sizes beyond those reported here?',
      'Which ablations would separate the effect of the balancing loss from the router initialisation?',
      'Do the reported efficiency gains hold for inference as well as training?',
    ],
  };
}

export type MockCompletionMode = 'valid' | 'invalid-once' | 'document';

export interface MockProviderOptions {
  /**
   * `valid` (default) always answers with a schema-valid fixture brief.
   * `invalid-once` answers the first completion with malformed JSON, then
   * behaves like `valid`; it exists to exercise the validation retry.
   */
  mode?: MockCompletionMode;
  /** Overrides the fixture brief returned by `complete`. */
  brief?: Brief;
  /** Usage reported on every completion; defaults to zeros. */
  usage?: TokenUsage;
}

const DEFAULT_MOCK_USAGE: TokenUsage = { inputTokens: 0, outputTokens: 0 };

const FIXTURE_QUOTE = 'The mock provider returns a deterministic offline brief fixture.';

/** Section ids rendered into the prompt as `## id: <sectionId>`. */
function promptSectionIds(prompt: string): string[] {
  const ids: string[] = [];
  for (const match of prompt.matchAll(/^## id: (\S+)\s*$/gm)) {
    const id = match[1];
    if (id !== undefined && id.length > 0) ids.push(id);
  }
  return ids;
}

/**
 * A deterministic, schema-valid fixture brief for the supplied prompt. The
 * quote is synthetic and only meant to exercise validation and plumbing; it is
 * not presented as a real quote by any shipped screen.
 */
export function buildMockCompletionBrief(prompt: string): Brief {
  const sectionIds = promptSectionIds(prompt);
  const sectionId = sectionIds[0] ?? 's1';

  return {
    tldr: 'Deterministic offline fixture: the mock provider performs no model inference.',
    truncation: [],
    sections: [
      {
        sectionId,
        summary: 'Fixture summary generated without a model call.',
        claims: [
          {
            id: 'c1',
            text: FIXTURE_QUOTE.replace(/[.!?]+$/, ''),
            kind: 'claim',
            quotes: [{ text: FIXTURE_QUOTE }],
          },
        ],
      },
    ],
    terms: [
      { term: 'mock provider', definition: 'Deterministic offline fixture; no model is called.' },
    ],
    openQuestions: ['How would a real provider phrase this summary?'],
  };
}

/* ------------------------------------------------- document-mode fixtures */

/** Quote planted on every document-mode run; it is in no source text. */
export const PLANTED_QUOTE = 'this sentence appears nowhere in the source material';

/** Picks per prompt section; regenerating one section still yields two claims. */
const DOCUMENT_PICKS_PER_SECTION = 2;
/** A regeneration calls `complete` again, so rotation must move by more than 2. */
const DOCUMENT_ROTATION_STRIDE = 3;
/** A drifted quote must be long enough that dropping a word stays fuzzy. */
const DRIFT_MIN_CHARS = 70;
/** The fuzzy resolver rejects a span below this similarity (ARCHITECTURE 7.2). */
const DRIFT_MIN_SIMILARITY = 0.9;
const MIN_QUOTE_WORDS = 6;
const MAX_QUOTE_CHARS = 300;

interface PromptSectionBlock {
  id: string;
  charStart: number;
  charEnd: number;
  body: string;
}

interface DocumentClaimDraft {
  sectionId: string;
  candidates: readonly string[];
  body: string;
  claim: Claim;
}

/**
 * Read `## id: <id>` blocks from the rendered prompt. A block may carry a
 * `role: <role>` line (prompt v6 onward) before the character range; the block
 * ends at the next section heading or at the prompt's `## Task` heading. The
 * role and range lines are matched but not trusted (the prompt template owns
 * them).
 */
function promptSectionBlocks(prompt: string): PromptSectionBlock[] {
  const blocks: PromptSectionBlock[] = [];
  const pattern =
    /^## id: (\S+)[ \t]*\r?\n(?:role: \S+[ \t]*\r?\n)?(\d+)-(\d+)[ \t]*\r?\n([\s\S]*?)(?=\r?\n## id: |\r?\n## Task\b|(?![\s\S]))/gm;

  for (const match of prompt.matchAll(pattern)) {
    const id = match[1];
    const charStart = Number(match[2]);
    const charEnd = Number(match[3]);
    const body = match[4];
    if (id === undefined || body === undefined) continue;
    if (!Number.isFinite(charStart) || !Number.isFinite(charEnd)) continue;
    blocks.push({ id, charStart, charEnd, body });
  }
  return blocks;
}

/** Trim a candidate to the quote schema's word and character bounds. */
function fitQuote(text: string): string | null {
  const words = text
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 0);
  if (words.length === 0) return null;

  let fitted = words.slice(0, QUOTE_MAX_WORDS).join(' ');
  while (fitted.length > MAX_QUOTE_CHARS && wordCount(fitted) > MIN_QUOTE_WORDS) {
    fitted = fitted.replace(/\s+\S+$/, '');
  }

  return claimQuoteTextSchema.safeParse(fitted).success ? fitted : null;
}

/**
 * Sentence candidates for one section. A short sentence is joined with the
 * sentences after it until it reaches six words, because the quote schema
 * rejects shorter spans; a very long sentence is cut to the schema word cap.
 * a single space is safe because the resolver normalises whitespace.
 */
function quoteCandidates(body: string): string[] {
  const sentences = splitSentences(body.split(TRUNCATION_MARKER).join('\n'));
  const candidates: string[] = [];

  for (let index = 0; index < sentences.length; index += 1) {
    const sentence = sentences[index];
    if (sentence === undefined) continue;

    let combined = sentence;
    let cursor = index;
    while (wordCount(combined) < MIN_QUOTE_WORDS && cursor + 1 < sentences.length) {
      cursor += 1;
      combined = `${combined} ${sentences[cursor]}`;
    }

    const fitted = fitQuote(combined);
    if (fitted !== null) candidates.push(fitted);
  }

  return candidates;
}

/**
 * Two candidates per section, offset by the completion counter. A section
 * regeneration is a later `complete` call, so its start index moves by the
 * stride and it picks different sentences from the same section text.
 */
function pickCandidate(candidates: readonly string[], offset: number): string {
  const count = candidates.length;
  if (count === 0) return FALLBACK_SENTENCE;
  const index = ((offset % count) + count) % count;
  return candidates[index] ?? FALLBACK_SENTENCE;
}

function stripTerminalPunctuation(text: string): string {
  return text.replace(/[.!?]+$/, '');
}

function isVerbatimInBodies(bodies: readonly string[], quote: string): boolean {
  const needle = normalize(quote).norm;
  return bodies.some((body) => normalize(body).norm.includes(needle));
}

interface DriftCandidate {
  index: number;
  letters: number;
}

/**
 * Drop one interior 2-6 letter word from a >= 70 character span, choosing the
 * shortest word whose removal still clears the resolver's similarity
 * threshold. A long word (e.g. "simple", seven characters with its space)
 * pushes a 150-character span under 0.9 once the fuzzy window grows by a
 * neighbouring token, so the shortest candidate is tried first. The result is
 * checked against every section body so the caller knows the fuzzy resolver,
 * not the exact pass, will find it.
 */
function driftQuote(
  quote: string,
  candidates: readonly string[],
  bodies: readonly string[],
): string | null {
  const source =
    quote.length >= DRIFT_MIN_CHARS
      ? quote
      : (candidates.find((candidate) => candidate.length >= DRIFT_MIN_CHARS) ?? quote);
  if (source.length < DRIFT_MIN_CHARS) return null;

  const tokens = source.split(/\s+/);
  const sourceNorm = normalize(source).norm;
  const candidatesByLength: DriftCandidate[] = [];

  // Keep the first four tokens intact: the fuzzy resolver seeds on them, so a
  // drop earlier than this would make the quote unresolvable rather than fuzzy.
  for (let index = 4; index < tokens.length - 1; index += 1) {
    const token = tokens[index];
    if (token === undefined) continue;

    const letters = token.replace(/[^\p{L}]/gu, '');
    if (letters.length < 2 || letters.length > 6) continue;
    candidatesByLength.push({ index, letters: letters.length });
  }

  candidatesByLength.sort((a, b) => a.letters - b.letters || a.index - b.index);

  for (const candidate of candidatesByLength) {
    const drifted = [
      ...tokens.slice(0, candidate.index),
      ...tokens.slice(candidate.index + 1),
    ].join(' ');
    if (wordCount(drifted) < MIN_QUOTE_WORDS) continue;
    if (!claimQuoteTextSchema.safeParse(drifted).success) continue;
    if (isVerbatimInBodies(bodies, drifted)) continue;
    if (similarity(normalize(drifted).norm, sourceNorm) < DRIFT_MIN_SIMILARITY) continue;
    return drifted;
  }

  return null;
}

/**
 * A document-mode brief: claims quote real sentences from the supplied
 * sections, with three deliberate stress cases - a planted quote that resolves
 * nowhere, fuzzy-only drifted quotes, and rotation so regeneration changes the
 * picks. Claim kinds are classified from the quoted sentence, not its position.
 */
export function buildDocumentBrief(prompt: string, call: number): Brief {
  const rotation = (call - 1) * DOCUMENT_ROTATION_STRIDE;
  const parsed = promptSectionBlocks(prompt).map((section) => ({
    sectionId: section.id,
    body: section.body.split(TRUNCATION_MARKER).join('\n'),
    candidates: quoteCandidates(section.body),
  }));

  const usable = parsed.filter((section) => section.candidates.length > 0);
  const sections =
    usable.length > 0
      ? usable
      : [
          {
            sectionId: parsed[0]?.sectionId ?? 's1',
            body: '',
            candidates: [FALLBACK_SENTENCE],
          },
        ];

  const drafts: DocumentClaimDraft[] = [];
  sections.forEach((section, sectionIndex) => {
    for (let pick = 0; pick < DOCUMENT_PICKS_PER_SECTION; pick += 1) {
      const offset = rotation + sectionIndex * DOCUMENT_PICKS_PER_SECTION + pick;
      const quote = pickCandidate(section.candidates, offset);
      drafts.push({
        sectionId: section.sectionId,
        candidates: section.candidates,
        body: section.body,
        claim: {
          id: `c${drafts.length + 1}`,
          text: stripTerminalPunctuation(quote),
          kind: classifyMockKind(quote, section.sectionId),
          quotes: [{ text: quote }],
        },
      });
    }
  });

  const second = drafts[1];
  if (second !== undefined) {
    second.claim = {
      ...second.claim,
      // The planted quote exists only to exercise the "not found" path; it is
      // not an assertion about the paper, so it is always a claim.
      kind: 'claim',
      text: PLANTED_QUOTE,
      quotes: [{ text: PLANTED_QUOTE }],
    };
  } else {
    const only = sections[0];
    drafts.push({
      sectionId: only?.sectionId ?? 's1',
      candidates: only?.candidates ?? [FALLBACK_SENTENCE],
      body: only?.body ?? '',
      claim: {
        id: 'c2',
        text: PLANTED_QUOTE,
        kind: 'claim',
        quotes: [{ text: PLANTED_QUOTE }],
      },
    });
  }

  const bodies = sections.map((section) => section.body);
  drafts.forEach((draft, index) => {
    if (index === 1 || (index + 1) % 3 !== 0) return;
    const drifted = driftQuote(draft.claim.quotes[0]?.text ?? '', draft.candidates, bodies);
    if (drifted === null) return;
    draft.claim = {
      ...draft.claim,
      text: stripTerminalPunctuation(drifted),
      quotes: [{ text: drifted }],
    };
  });

  return {
    tldr:
      'Document-mode mock brief: every claim quotes a real sentence, so grounding, ' +
      'coverage and click-to-jump can be exercised without a model call.',
    truncation: [],
    sections: sections.map((section) => ({
      sectionId: section.sectionId,
      summary: 'Claims below quote sentences taken directly from this section.',
      claims: drafts
        .filter((draft) => draft.sectionId === section.sectionId)
        .map((draft) => draft.claim),
    })),
    terms: [
      {
        term: 'document mode',
        definition: 'A deterministic provider that quotes the supplied section text.',
      },
    ],
    openQuestions: ['How would a real provider phrase these claims differently?'],
  };
}

export function createMockProvider(options: MockProviderOptions = {}): LlmProvider {
  const usage = options.usage ?? DEFAULT_MOCK_USAGE;
  let calls = 0;

  return {
    id: 'mock',
    label: 'Mock (offline fixtures)',
    model: 'mock',
    async summarise(request: SummariseRequest): Promise<Brief> {
      return buildMockBrief(request);
    },
    async chat(request): Promise<string> {
      const lastUser = [...request.messages].reverse().find((message) => message.role === 'user');
      const asked = lastUser === undefined ? 'nothing yet' : truncateWords(lastUser.content, 20);
      return (
        `[mock] Offline fixture response. You said: “${asked}”. ` +
        'This build ships no network provider, so no source text leaves the machine.'
      );
    },
    async complete(request: CompletionRequest): Promise<CompletionResult> {
      calls += 1;
      if (options.mode === 'invalid-once' && calls === 1) {
        return {
          text: '{"tldr": "This fixture is deliberately invalid JSON',
          usage,
          finishReason: 'stop',
        };
      }
      const brief =
        options.brief ??
        (options.mode === 'document'
          ? buildDocumentBrief(request.user, calls)
          : buildMockCompletionBrief(request.user));
      return { text: JSON.stringify(brief), usage, finishReason: 'stop' };
    },
  };
}
