# BRIEF

A brief is the generated summary of one paper plus the evidence that ties it to the text. It is LLM output, so it is untrusted: a claim is only "found" when its quote resolves against the extracted text, and even then the quote proves the sentence exists, not that the claim is faithful (section 3). This document is the reference for the fields, the pipeline, the v4 validation rules and the known limits. `docs/ARCHITECTURE.md` section 8 keeps the transport, provider and caching details; `docs/EVALS.md` keeps the measurement.

## 1. What a brief is

| Field | Shape and cap | Grounded |
|---|---|---|
| `overview` | optional object: `contribution` (at most 40 words; required if `overview` is present), `researchQuestion` and `dataAndSetting` (at most 40 words or null), `studyType` from the closed taxonomy (section 5) | no quote; a judgement over the abstract |
| `tags` | optional, at most 8 strings, each a `studyType` value or a term present in the title, abstract or section text | a term tag only; the tag rule (section 5) |
| `tldr` | at most 60 words | no; model prose |
| `sections[].sectionId` | a section id supplied in the prompt | - |
| `sections[].summary` | at most 80 words | no; model prose |
| `sections[].claims[].text` | one sentence, non-empty | only through its quotes |
| `sections[].claims[].kind` | `method`, `result`, `claim` or `limitation` (section 4) | kind rules in section 4 |
| `sections[].claims[].metric`, `.value`, `.comparison` | optional, `result` only, each copied from the claim's quote | digits in `metric`/`value` checked by the number rule (section 4) |
| `sections[].claims[].quotes` | 1-3 quotes, each 6-500 characters and 6-60 words, optional page hint | resolved to an anchor (section 3) |
| `terms[]` | at most 8 `{ term, definition }` | no |
| `openQuestions[]` | at most 5 strings | no |

Claim ids are unique across the brief. Local briefs scope them per section (`s1:c1`).

The body is stored at `sources/<id>/brief.json` as `{ promptVersion, model, contentHash, brief, warnings, coverage, usage }`. The `briefs` row holds the prompt version, model, content hash, coverage, usage, claim count and status, for cache lookup and cost; each quote that resolves gets an `anchors` row with `owner_kind = 'brief_claim'`. The cache key is `(contentHash, promptVersion, model)` (`docs/ARCHITECTURE.md` section 10).

## 2. How it is produced

1. Text: extraction, normalisation and the section tree. Detection gives each heading a role from its number-stripped title in English or Finnish - `abstract`, `introduction`, `method`, `results`, `discussion`, `conclusion`, `back-matter` or `body` - and a subsection with no role of its own inherits its parent's; after an appendix in the document's second half, anything whose title does not name a body role is back matter. The prompt takes top-level sections only and leaves back matter out: references, bibliography, acknowledgements, appendices/annexes and a table of contents, however they are titled in either language. The abstract and front matter stay in. The guard refuses to drop anything when filtering would keep no section or remove more than 60% of the characters, because then the outline is more likely wrong than the paper is mostly bibliography; the excluded ranges stay in the section tree, and the reader notes that references and appendices are not summarised.
2. Input: the title (the library title, or the PDF filename for a detached file), authors, year, the abstract as its own block (section 6), and each section's text with its id, detected role and char range, inside that call's total section budget: 96,000 characters by default, with a 12,000-character ceiling and a 2,000-character floor per section, shared in proportion to each section's size when they do not all fit (`docs/ARCHITECTURE.md` section 8). A section cut in the middle keeps a `[truncated]` marker, and the brief records what was sent as one `truncation` entry per cut section (`sectionId`, `charsSent`, `charsTotal`); counts only, never the omitted text. Roles and ranges are shown to the model as context and are never trusted on return.
3. One hosted call per brief at temperature 0, asking for strict JSON against `prompts/brief.v7.md` (`PROMPT_VERSION = 'brief@7'`). There is no token streaming into the pane; it shows a loading state until a validated brief exists.
4. Validation: zod shape, section ids, quote bounds, then the v4 semantic checks in sections 4 and 5 when generation supplies the grounding text (the hosted call, and the local per-section answer and final merge). A rejected answer is first offered to the salvage pass (`src/lib/brief/salvage.ts`): it never relaxes a rule, but repairs or drops only the offending items - a short quote that occurs verbatim is widened to its enclosing sentence, an over-long quote is trimmed, an unusable quote and a claim left without one are dropped, an unknown or duplicate section is dropped, and an unquoted number costs the `metric` and `value` rather than the claim. When no section was lost and at most a tenth of the claims (at least one) were dropped, the repaired brief is accepted without a second paid call. Otherwise one retry appends the strict failing lines, both attempts are salvaged, and the answer that kept more claims (then more quotes) wins. A failure that cannot be repaired twice ends the brief as `E_LLM_SCHEMA`.
5. Anchors: each quote is resolved exact first, then fuzzy at similarity >= 0.90, with the page hint used only as a tiebreaker (`docs/ARCHITECTURE.md` section 7). A quote that resolves nowhere stays visible and marked; the claim is never deleted.
6. Coverage: resolved claims / total claims. Below `GROUNDING_WARN = 0.8` the badge turns amber and the weak sections are named.

**Paper details.** The brief body carries `paperFingerprint`, a SHA-256 over the title, authors and year exactly as the prompt rendered them. Those three are prompt inputs but not part of `contentHash`, so editing them in the library still serves the cached brief. The reader compares the stored value with the paper's current details and, when they differ, shows the stale-details notice instead of regenerating silently; the provenance row's Regenerate rewrites the fingerprint. A brief stored before the field existed carries none and shows no notice, and the fingerprint never enters the cache key.

**Long documents (`brief-long@3`).** When the whole text does not fit one prompt, the hosted pipeline switches to the per-section mode: each promptable section is sent alone, at temperature 0 with a 2,000-output-token budget, and answers with that section's summary and claims under claim ids scoped to it (`s1:c1`), validated like any other section answer. A single section longer than the 12,000-character per-section budget is split into overlapping chunks (`src/lib/brief/chunkSection.ts`, 800-character overlap, up to 8 chunks per section), each briefed the same way, and the surviving chunk answers are merged with overlap claims deduplicated; only a section still uncovered after the chunk cap records a `truncation` entry. Each section or chunk answer is salvaged the same way: a repair that kept every claim is accepted without a retry, and a section whose chunks all fail after retry is skipped, its id and error code recorded in the brief body's `skipped` list, while the rest of the brief is kept. A section whose first answer stops at the output limit is accepted when salvageable, otherwise skipped at once as `E_LLM_TRUNCATED` rather than retried under the same budget; when every section is skipped the brief fails as `E_BRIEF_INPUT`. One further synthesis call then sees only the kept summaries and claim texts and supplies the paper-level `tldr`, `overview`, `tags`, terms and open questions; its own sections are discarded. Long briefs store `promptVersion = brief-long@3`, so their cache entry is separate from a single-call `brief@7` one.

Regenerate section makes one more call for that section alone and replaces only its summary and claims. The paper-level `tldr`, `overview`, `tags`, terms and open questions are kept.

**Local profile.** `prompts/brief.local.v4.md` (`brief-local@4`) is a different pipeline: each section is rendered with its detected role and numbered sentences, the model returns `cites` (1-3 sentence numbers) instead of quote text, and the app copies the cited sentences verbatim into `quotes`. A `result` may also carry `metric`, `value` and `comparison`, copied from the sentences it cites. It calls the model once per section, sequentially, skipping a section that fails twice, then makes one synthesis call (`prompts/brief.local.synthesis.v2.md`) that supplies the paper-level `tldr`, `overview` and `tags`; the prompt budget is 2,000 characters per section. Because the prompt now asks for the v4 fields, the strict `E_BRIEF_KIND`, `E_BRIEF_NUMBER` and `E_BRIEF_TAG` rules run for the local profile too. Salvage applies per section: a cited sentence that is too short is widened, and a copied `metric` or `value` that does not occur in the cited sentence is dropped while the section and its quote are kept. An invalid `overview` or `tags` from the synthesis is dropped rather than failing the brief.

**Reopening a paper.** The reader shows the source's newest stored brief whenever one exists, even when it was written from earlier text or a former prompt family. `selectStoredBriefForRestore` (`src/lib/brief/restore.ts`) compares the record's `contentHash` with the hash of this open's normalised text and abstract, and its `promptVersion` with the versions this build writes: `brief@7`, `brief-local@4` and `brief-long@3`. A match on both is current. Anything else is shown as outdated: the claims, anchors and coverage stay readable, the pane says so, section regeneration is refused so a current section can never be merged into the old record, and the only update offered is a whole-brief regenerate. Restoring writes nothing; the old row keeps its cache key and is superseded only when a new generation succeeds.

## 3. Grounding contract

"Found" means a lexical anchor. The normalised quote occurs in the normalised text at similarity 1.0 (`exact`) or the best window scores >= 0.90 (`fuzzy`); the page hint only ranks candidates, and the stored anchor carries page, rectangles, prefix and suffix. On re-anchoring only, `context` (prefix/suffix window) and `orphan` also occur.

That proves the sentence exists at that place in the extracted text. It does not prove the claim is faithful: the quote may be narrower than the claim, the claim may overstate it, the kind may be wrong, or the number may be missing or invented. Fidelity is judged by the hallucination spot check in `docs/EVALS.md` section 4, not by resolution. Resolution is lexical, not entailment.

Ungrounded by design: `tldr`, section summaries, open questions, term definitions, and the `overview` prose, including its study type. Tags are grounded only weakly: a term tag must occur in the title, abstract or section text, and a study-type tag carries the same judgement as `overview.studyType`.

A reader may therefore trust the quote text and the jump to its page; a resolved claim means its evidence can be read in place. The claim text is the model's reading of that evidence. Coverage says how much of the brief is anchored, not how much is true. A fully covered brief can still contain a faithful-looking claim that its quote does not entail.

## 4. Claim kinds and the result rule

- `method` - how the work was done (data, model, procedure, apparatus).
- `result` - an outcome the section reports.
- `claim` - an assertion, argument, definition, expectation, motivation or requirement.
- `limitation` - what the work does not establish.

v4 adds two checks that run at validation, before anchoring, for every profile that passes the grounding text:

- **Outcome rule.** A `result`'s quotes must report an outcome: a number, a percentage, a comparison, or an explicit find/show/observe/report/measure verb. The check reads the quote text, never the claim text. A requirement, motivation, definition or plan is a `claim`, never a `result`; when a sentence could be either, it is a `claim`. The detected section role narrows the marker: an `introduction` or `method` heading needs an explicit reported-outcome phrase, so a digit alone ("we analysed 12 models") is not enough there, while `results`, `abstract` and an unrecognised section keep the wider marker. Violations fail with `E_BRIEF_KIND`.
- **Number rule.** A `result` may add `metric`, `value` and `comparison`, copied exactly from one of its quotes and never computed, rounded or restated. Every number in `metric` or `value` must occur in one of the claim's quotes; a stated figure missing from the quotes fails with `E_BRIEF_NUMBER`. Numbers in the claim text are not checked.

Both are validation failures, and the salvage pass treats them item by item rather than silently: an unquoted number drops the claim's `metric` and `value` (the claim and its quote survive), while a `result` whose quotes report no outcome is re-tagged `claim` and keeps its evidence, losing only the result fields (`metric`, `value`, `comparison`). The repair is recorded in the brief's `warnings`; a re-tag is not a loss, so it never forces the paid retry on its own, while a repair that cost more than a tenth of the claims still does, and an output that cannot be repaired ends as `E_LLM_SCHEMA`. Both need the grounding text (title, abstract and section text). The hosted pipeline passes it, and so does the local profile: each section answer is checked against that section's text, and the merged brief against the whole paper. Before v4 nothing checked this - validation covered shape, section ids and quote length only - so a requirement labelled `result` passed and was counted as a grounded finding.

The rules read the paper's body only. Back matter is not prompted (section 2), so a bibliography entry or an appendix page never supplies a claim, a `result` or a number.

## 5. Tags and the study-type taxonomy

`overview.studyType`, when the overview is present, comes from a closed list and is exactly one value:

`empirical`, `theoretical`, `system`, `dataset`, `benchmark`, `survey`, `meta-analysis`, `replication`, `negative-result`, `position`, `other`.

`empirical` covers a study that collects or measures data, including a clinical or observational study; `system` is a built artifact or architecture; `dataset` and `benchmark` announce a resource or an evaluation protocol; `replication` repeats prior work; `negative-result` reports a null or failed outcome as its point. `other` is for a paper that genuinely fits none; it is not a fallback for uncertainty.

`tags` are at most 8 strings. Each is either a `studyType` value or a term copied verbatim from the paper's title or abstract, not generated from the body. The validator matches a term against the title, abstract and section text, so a phrase that occurs only in the body also passes; the prompt still asks for the title or abstract. A tag that matches neither fails with `E_BRIEF_TAG`, and more than 8 tags fails shape validation. Free-form AI tags are not allowed because they are indistinguishable from real metadata once they reach retrieval and library filters, and nothing can check them against the paper; restricting them to a fixed study-type value or a string already present in the paper keeps them verifiable and stable across prompt versions.

## 6. Abstract-first

The prompt abstract is chosen in this order: the stored `sources.abstract` (Crossref, arXiv, or the edit form) when it is non-blank; otherwise the first top-level section whose kind is `abstract` and whose text is non-blank; otherwise `null`. It is whitespace-collapsed onto one line, and `null` renders as `Unknown`. Before `brief@4` it was not sent at all: `resolveSource` built `{ title, authors, year }` and the model worked from section text alone.

From v4 the abstract enters the prompt as its own labelled block, not as a pseudo-section, and it settles the research question, the contribution, the study type and the headline result. Where a section sentence conflicts with it, the brief follows the abstract; the section claim is not promoted on its own. A paper with neither a stored abstract nor an abstract-kind top-level section supplies `Unknown`, and the same judgement falls to the title and body.

The abstract string that enters the prompt is part of `contentHash`, so editing or fetching an abstract produces a new brief rather than reusing the old one. Briefs stored under earlier versions hashed without it.

## 7. Known limits and open work

- Section summaries, the `tldr`, open questions and term definitions are ungrounded prose. They orient; they are not evidence.
- The kind and number checks are heuristics over the claim's quotes and its stated fields. They catch a mislabelled requirement and a number missing from its quote; they cannot tell whether a `result` is the paper's main result, or whether a number was copied from the wrong sentence.
- Quote resolution is lexical. A paraphrase that lands under 0.90 is `not found` even when a human would accept it; an exact match can still be off-topic for the claim.
- The mock provider (`src/services/llm/mock.ts`) demonstrates plumbing only: it classifies kinds by regex and returns extracted sentences as claims, so it is not inference and its output says nothing about brief quality.
- The local profile now applies the v4 rules, at the cost of the new strictness: a 4B model that mislabels a `result` loses that claim, and an invented figure loses only the claim's `metric` and `value`, not the section; its quote survives. Only output salvage cannot repair costs the section.
- `E_LLM_CONTEXT` now appears only when even the per-section path cannot be started: the single call's failure is what switches `mode: 'auto'` to the per-section brief, so a paper that used to stop here is briefed section by section instead. The message names the token estimate and the provider window, and no request is sent. The per-section path itself has no total budget, and splits a single section over 12,000 characters into up to 8 overlapping chunks before recording any remaining uncovered tail in `truncation`.
- The model never sees the cut middle of an over-budget section, so a claim about that text is missing rather than merely unquoted. The brief's `truncation` list and the pane notice say how much of each section was sent; the head and tail are the only part that can be quoted.
- A section the per-section runner dropped after two failed attempts is stored in the brief body's `skipped` list (`sectionId`, error `code`) and the pane names it above the TL;DR, so a brief never silently omits a section. Its summary and claims are absent; regenerate the brief to try the section again.
- The recorded brief eval (`npm run eval:brief`, `tests/evals/brief.eval.ts`) covers the validator and the anchors: acceptance and issue-code parity over six committed candidates in `tests/fixtures/llm/brief/`, then quote coverage and resolution latency for the accepted ones. It does not measure cost, model quality or claim fidelity; a validating brief can still overstate its quote. `npm run eval:brief-live` runs one paper against a live endpoint and needs credentials. Claim fidelity is measured only by the hallucination spot check (`docs/EVALS.md` sections 4-5).
- The taxonomy is a fixed list. A new study form needs a prompt version bump and a doc change; it is not inferred.

## 8. For a researcher

- Filter to results first: the kind filter shows what the paper reports before the method claims explain how.
- Read the at-a-glance block as orientation (study type, contribution, headline result, tags), then the TL;DR. Neither is evidence.
- Treat tags as retrieval aids, for finding and grouping papers. They are either a study-type value or words copied from the paper's own text, not topics the model inferred.
- Verify any number against its quote before citing or quoting it. The number rule narrows this risk; it does not remove it.
- Follow the coverage badge: below 80% the brief is missing anchors, and a `not found` quote means the sentence could not be located, not that the paper does not say it.
- A claim's kind is a reading, not a label from the paper. When the distinction matters, read the quoted sentence and decide.
- When sections were cut to the input cap or skipped after repeated failures, the pane offers a section-by-section brief and names how many model calls it costs. It is not automatic: the brief you already have stays until you choose it.
