# EVALS

The anchor layer is the product's load-bearing assumption, so it gets a fixture set, machine-recorded labels, thresholds, and a gate. Brief quality is evaluated as grounding, not prose: a beautiful summary with unresolved quotes fails.

## 1. Fixture set

Thirteen open-access papers across five producers (arXiv, PLOS, Frontiers, MDPI, eLife), chosen for layout variety and producer diversity, not topic. E01-E10 are the gate set; E11-E13 (`tier: extra`) extend producer coverage beyond the original ten. PDFs are downloaded by `npm run fixtures:fetch` into `tests/fixtures/pdfs/` (gitignored); the manifest with URLs and SHA-256 is committed.

| ID | Paper | Identifier | Layout / stress |
|---|---|---|---|
| E01 | Vaswani et al., Attention Is All You Need (2017) | arXiv:1706.03762 | Single column, equations, figures |
| E02 | Devlin et al., BERT (2019) | arXiv:1810.04805 | ACL two column, tables |
| E03 | He et al., Deep Residual Learning (2016) | arXiv:1512.03385 | CVPR two column, captions |
| E04 | Goodfellow et al., Generative Adversarial Nets (2014) | arXiv:1406.2661 | NeurIPS single column, older LaTeX |
| E05 | Ioannidis, Why Most Published Research Findings Are False (2005) | doi:10.1371/journal.pmed.0020124 | Journal two column, sidebars, long references |
| E06 | Rajpurkar et al., SQuAD (2016) | arXiv:1606.05250 | ACL two column, appendix |
| E07 | Pennington et al., GloVe (2014) | arXiv:1405.3531 | EMNLP two column, dense tables |
| E08 | Brown et al., Language Models are Few-Shot Learners (2020) | arXiv:2005.14165 | 75 pages, long report, slow tier |
| E09 | Kingma and Welling, Auto-Encoding Variational Bayes (2014) | arXiv:1312.6114 | Single column, math-heavy |
| E10 | Mikolov et al., word2vec (2013) | arXiv:1301.3781 | Single column, older Type 1 fonts |
| E11 | Shipp, Neural Elements for Predictive Coding (2016) | doi:10.3389/fpsyg.2016.01792 | Frontiers template, inline citations; `tier: extra` |
| E12 | Yeong et al., Sensor and Sensor Fusion Technology in Autonomous Vehicles (2021) | doi:10.3390/s21062140 | MDPI template, long review; `tier: extra` |
| E13 | Tye et al., Proteotoxicity from aberrant ribosome biogenesis compromises cell fitness (2019) | doi:10.7554/eLife.43002 | eLife template, figure-heavy article; `tier: extra` |

Producer labels for the extra tier: E11 Frontiers, E12 MDPI, E13 eLife (E05 PLOS is the fourth non-arXiv paper; E01-E04 and E06-E10 are arXiv). The corpus requirement is met: five producers in total and four non-arXiv papers.

Slow tier: E08 is excluded from the default run (`EVAL_INCLUDE_SLOW=0`) and included before releases. All ten gate papers are used for the M0.5 gate; nine for routine runs. The three `tier: extra` papers run through the same harness and are reported on a secondary line; the gate metrics in section 3 stay primary over E01-E10.

Manifest entry:

```json
{
  "id": "E01",
  "url": "https://arxiv.org/pdf/1706.03762",
  "sha256": "<committed>",
  "pages": 15,
  "license": "arXiv non-exclusive",
  "tier": "default"
}
```

## 2. Machine-recorded labels

Each paper gets 13 labels: 10 `found` verbatim body sentences (spread over pages where possible), 3 `fuzzy` mutations (one interior word dropped, recorded against the original range), and 2 `not-found` cross-paper negatives (three words replaced) that must not resolve. Thirteen papers yield 195 labels: 130 found, 39 fuzzy, 26 negatives. Every metric in section 3 is measured from these files.

Labels are machine-recorded, not hand-typed: `scripts/generate-labels.ts` samples under a fixed seed, reads every offset from the extraction output, runs the resolver on each label, and refuses to write one that does not resolve as its `expect` says. The contract is `tests/fixtures/labels/schema.json`, described in `tests/fixtures/labels/README.md`. Labels are frozen once written; they are not regenerated when prompts or models change.

```json
{
  "paperId": "E01",
  "extractor": "pdfjs@5.7.284",
  "claims": [
    {
      "id": "E01-c01",
      "section": "3.2 Multi-Head Attention",
      "quote": "We found it beneficial to linearly project the queries, keys and values h times with different, learned linear projections",
      "page": 4,
      "charStart": 18234,
      "charEnd": 18357,
      "expect": "found",
      "labeler": "generator",
      "checked": false
    }
  ]
}
```

Offsets are offsets in the extraction produced by the pinned extractor version. Re-extracting with a different pdf.js version invalidates every label, which is why `extractor` is recorded per file and the fixture set pins the version.

The human judgement in the anchor evaluation is the hallucination spot check in section 4; the labels themselves are not hand-labelled.

## 3. Metrics and thresholds

| Metric | Definition | Gate |
|---|---|---|
| Quote match rate | claims with >= 1 resolved quote / total labelled claims | >= 95% |
| Range precision | resolved claims whose original char range has IoU >= 0.5 with the label / resolved claims | >= 99% |
| False positives | resolved to a range that does not overlap the label | 0 on fixtures |
| Fuzzy share | matches with method `fuzzy` / resolved | <= 15% (higher means quotes are paraphrased) |
| Coverage | resolved claims / claims in generated brief, per paper | median >= 80%, none < 60% without a warning |
| Hallucination rate | spot-checked claims judged unsupported by their quote / checked | <= 2% |
| Orphan accounting | unresolved claims that remain visible or are reported / unresolved | 100% |
| Resolution latency | `resolveQuote` per claim, p50 and p95 | p95 < 150 ms |
| Re-anchor survival | anchors re-resolved after simulated re-extraction / anchors | >= 99%, remainder orphaned and visible |
| Section precision | detected section starts within +/- 1 page of label / labels | >= 90% |
| Section recall | labelled sections detected / labels | >= 85% |
| Cost per paper | USD from token accounting for one default brief | reported, budget cap enforced |
| Brief latency | request to validated brief, p50/p95 | p95 < 90 s for a 20-page paper |

The M0.5 gate uses match rate, range precision, false positives, latency, and re-anchor survival. Coverage, hallucination, section metrics, and cost become release gates from M2 onward.

## 4. Hallucination spot check

10 claims per paper (100 total) are judged by a human against their resolved quote, without reading the rest of the paper:

| Judgement | Meaning |
|---|---|
| Supported | The quote entails the claim as written |
| Partial | The quote supports a weaker or narrower version |
| Unsupported | The quote does not support the claim, or the claim adds facts absent from it |

Unsupported claims are recorded with paper, claim id, and quote. A rate above 2% blocks release; above 1% requires a prompt review entry in the run report. The quote is the only evidence considered: if a claim is true but its quote does not show it, it is unsupported for this metric.

## 5. Two evaluation tiers

**Tier 1, deterministic (every PR that touches anchors, brief schema, or prompts).**

- Recorded LLM outputs at `tests/fixtures/llm/<model>/<paper>.json` for the anchor eval, and hand-written candidate briefs at `tests/fixtures/llm/brief/` for the brief eval; both are committed.
- The anchor eval runs the full pipeline: zod validation -> anchor resolution -> coverage -> DB writes. The brief eval calls `validateBriefCandidate` and `resolveQuote` in-process (below).
- No network, fixed outputs, so match rate and range precision are stable and diffable.
- `npm run eval:anchors` and `npm run eval:brief`; the latter is described below.

**The recorded brief eval.** `npm run eval:brief` (`tests/evals/brief.eval.ts`) replays the six committed candidate briefs in `tests/fixtures/llm/brief/`. Each fixture carries a synthetic source, its section text, a candidate as JSON or a raw provider string, and a hand-recorded expectation. The harness calls `validateBriefCandidate` with the v4 grounding text and compares the acceptance bit and the sorted issue codes (`E_BRIEF_SCHEMA`, `E_BRIEF_QUOTE`, `E_BRIEF_SECTION`, `E_BRIEF_KIND`, `E_BRIEF_NUMBER`, `E_BRIEF_TAG`) against the fixture. For accepted briefs it also resolves every quote with the reader's `resolveQuote` and reports mean quote coverage and p50/p95 resolution time; that part is informational, the gate is acceptance and code parity, and the command exits non-zero on any mismatch. A fixture may also carry `model` (the model the recording came from) and `usage` (`inputTokens`, `outputTokens` as the provider reported them); such a case is priced with the pane's `estimateBriefCost` at `PRICING_AS_OF` and shown in a `cost` column, with an estimated total over the priced cases and a line naming the cases that carry no recorded usage. The committed fixtures say in their notes that their model and usage are representative, not recorded, so those figures are synthetic illustration until real recordings replace the fixtures. It does not measure billed cost, model quality or claim fidelity: there is no LLM call and no network, the fixtures are hand-written candidates, and a brief that validates can still state something its quote does not entail (section 4). Tier 2 below covers cost, latency and the fidelity spot check; the unit brief suites cover prompt assembly and parsing.

**Tier 2, live (before milestones and releases).**

- Real provider calls, `temperature=0`, the default set E01-E07, E09 and E10 (`E08` is slow-tier and optional; `E11`-`E13` are extra), current prompt and model.
- Measures cost, latency, coverage, hallucination spot check, and provider-specific schema failures.
- `npm run eval:brief-live -- E01 --model gpt-6-luna` (one paper per run; credentials from `OPENCODE_BASE_URL` and `OPENCODE_API_KEY`)
- Results written to `tests/evals/runs/<date>-<model>.json` (committed) and summarised in the PR or milestone note. No paper text in the result file, only ids, quote hashes, metrics, timings, and costs.

**Provider matrix.** Mock is Tier 1 only; OpenCode Go runs both tiers against the chat-completions endpoint, with `gpt-6-luna` as the default model (`gpt-5.6-luna` and `gpt-5.4-nano` offered as hints; all three are verified served by `https://api.openai.com/v1`). The live proof on E01 with `gpt-6-luna` under `brief@2` resolved 9/9 claims (100% coverage; 8 exact quotes, 1 fuzzy, 0 orphan) in 1 validation attempt at 2,519 prompt + 3,720 completion tokens over 32 s; its recording is `tests/fixtures/llm/opencode/gpt-6-luna-E01.json`, and the earlier `gpt-5.6-luna` recording stays as history. The native Anthropic transport (`src/services/llm/anthropic.ts`, `/v1/messages`) is on the recorded-fixture tier now (`tests/fixtures/llm/anthropic/`) and joins the live tier once a key is available; the Google transport (`src/services/llm/google.ts`, the Gemini OpenAI-compatible endpoint) is on the recorded-fixture tier too (`tests/fixtures/llm/google/`) and joins the live tier once a key is available; OpenAI has no recorded live run yet; its transport is covered by injected-transport tests. Ollama (local) is keyless and loopback-only and uses the on-demand runtime (ADR-012), and sits on the recorded-fixture tier for the transport only: Rust unit tests cover request, response and status mapping with injected transports and an injected endpoint, and TS adapter tests inject the transport too. On 2026-11-22 the on-demand runtime transport was smoke-tested end to end on Windows: the pinned archive downloaded at its exact size, passed SHA-256, extracted (flat layout, deflate), the private server answered on 127.0.0.1:11435, `qwen3:0.6b` pulled, and one JSON completion returned 32 prompt + 6 completion tokens; the server stopped cleanly. A first local brief-quality measurement on E01 is recorded below; broader live evals are still pending.

**Local 4B brief eval (E01, 2026-11-22).** One fixture paper and one model (`qwen3:4b`, 3 top-level sections, 4,805 section chars) on Windows, via a temporary harness that is not a committed replay fixture; the E01 PDF fixture is in place. It is a first measurement, not a broad eval.

- **Before, single whole-paper call.** Cold: a schema-valid brief with 1 of 3 sections and 1 claim (100% coverage of that single claim), 2,529 prompt + 280 completion tokens, 27.8 s on first model load and 5.7 s after a restart. Warm (5/5): `E_LLM_SCHEMA` after two attempts on a 5-word verbatim title quote, 5,189 + 524 tokens total, 5.2-5.9 s per attempt. The validator's 6-word minimum, not grounding, caused the rejection.
- **After, `brief-local@1` with the per-section runner.** 3 of 3 sections, 4 claims (s1:1, s2:2, s3:1), 100% coverage (3 exact, 1 fuzzy, 0 orphan), 4 provider calls (3 sections + 1 paper tldr), zero validation retries, 4,458 prompt + 793 completion tokens, 10.6 s. A repeat run was byte-identical in 7.9 s (seed 42). Anchors: s1:c1 exact 1.00 page 1; s2:c1 fuzzy 0.97 page 1; s2:c2 exact 1.00 page 1; s3:c1 exact 1.00 page 2. Terms 3, open questions 3.

Hosted providers now run `brief@6`; local uses `brief-local@3` and long documents `brief-long@2`. The measurement above was taken under `brief-local@1`. This is one paper with one model, so it does not establish general brief quality.

Recorded outputs are never hand-edited to make a test pass. If a prompt changes, new recordings are captured for the new `PROMPT_VERSION`; old recordings stay under the old version for comparison.

**The OCR eval.** `npm run eval:ocr <pdf>` (`scripts/ocr-eval.ts`) measures recognition on one real PDF, offline and without writing anything: pdf.js rasterises each selected page at 300 dpi through `@napi-rs/canvas`, the app's own engine recognises the bitmap, and `assembleOcrPage` / `mergeOcrPages` build the extraction — assembly is never reimplemented in the harness. It reports the page count and thin pages, characters recognised, characters per second, milliseconds per page, an approximate engine start time, WER and CER, and the anchor resolve report over 20 deterministically sampled reference sentences (can a sentence from the reference still be located in the recognised text?). Both sides of every comparison go through the app's `normalize()`, so the numbers describe what anchors and briefs actually see. `--max-pages` (default 5) bounds a run, and a poor score exits 0: this is a measurement, not a gate. No text is printed.

Accuracy has two references, and the printed line says which one was used. `--truth <file.txt>` compares against a supplied ground truth, one block for the selected pages or `\f`-separated pages in the same order; `--compare-text-layer` compares against the same page's pdf.js text, which on a digital fixture measures exactly the OCR-versus-native gap. No scanned fixture is committed yet, so `--compare-text-layer` is a ceiling, not the scan case: it reads two renderings of a digital page, and the first `--truth` run against a real scan is still to be recorded.

**Recorded OCR baseline (E01, 2026-11-23).** Two pages at 300 dpi with `--compare-text-layer`: WER 0.102 (107/1048 words), CER 0.050 (358/7138 characters), anchors 17/20 (13 exact, 4 fuzzy, 3 orphan), 817 characters per second and 3,979 ms per page. One digital paper and two pages, so it fixes an order of magnitude, not the scan case.

## 6. Prompt versioning and regression workflow

1. Change prompt text only by creating `prompts/brief.v(N+1).md` and bumping `PROMPT_VERSION` to `brief@N+1`.
2. Capture Tier 1 recordings for at least E01, E02, E05, and E08 with the new version; run `npm run eval:brief` and record its table.
3. Run `npm run eval:anchors` unchanged; anchors must not regress because a prompt changed.
4. Run Tier 2 on at least 3 papers (E01, E05, E08) with the default model; record cost, coverage, hallucination sample, and schema-retry count.
5. The PR body includes a table: metric, previous, new, delta. A drop greater than 2 percentage points in match rate, range precision, or coverage blocks merge; an increase in retries or cost above 20% needs a written reason.
6. Merge only when the fixture thresholds in section 3 pass. Never adjust a threshold in the same PR as a prompt change.

Cache keys include the prompt version, so old briefs remain readable and comparable. The UI labels a brief with its version in the details popover.

The current prompt is `brief@6`. v6 is v5 with one change: each section header names the detector's role (`abstract`, `introduction`, `method`, `results`, `discussion`, `conclusion`, `back-matter` or `body`), and the `result` rule reads it - results are expected in the abstract and in `results`, `discussion` and `conclusion`, while an `introduction`, `method` or `body` section needs an explicitly reported own outcome, and a digit alone (year, list index, figure/table number, attachment label) never makes a result. The same role line lands in the local section header (`brief-local@3`) and in the long-document section prompt (`brief-long@2`), so each profile's prompt file and version move together; the synthesis file is unchanged from `brief-local@2`. v5 is v4 with one change: the quote bound rises from 35 to 60 words and from 300 to 500 characters (the 6-word minimum and the 6-character minimum are unchanged), so longer verbatim spans validate; both bounds are enforced. v4 keeps v3's quote rules, caps and claim kinds and adds an optional `overview` (contribution, research question, study type), optional `tags`, the `metric`/`value`/`comparison` fields on a `result`, and the result and number rules (`docs/BRIEF.md` sections 4-6). v3 is v2 with one change: the quote bound rises from 25 to 35 words (the 6-word minimum and the 6-300 character bound are unchanged), so longer verbatim spans validate. v2 keeps v1's interpolation contract, JSON shape, quote rules, and length caps, and defines the four claim kinds: `result` (an outcome the section reports), `method` (how the work is done), `claim` (assertion, argument, definition, expectation, or requirement), and `limitation` (what the work does not establish). Requirements and motivation are never `result`, and an ambiguous sentence is a `claim`. v1 and v2 stay in `prompts/` untouched so briefs generated under `brief@1` and `brief@2` keep their labels and recordings.

## 7. Harness

```
tests/
  fixtures/
    pdfs/                 gitignored PDFs
    labels/<paper>.json   machine-recorded labels (committed)
    llm/<model>/<paper>.json  recorded outputs (committed)
  evals/
    extract.eval.ts       text quality: chars/page, dehyphenation, order
    resolve.eval.ts       match rate, precision, false positives, latency
    reanchor.eval.ts      simulated re-extraction survival
    sections.eval.ts      section precision/recall
    brief.eval.ts         acceptance/codes parity, quote coverage, latency, fixture cost
```

- Each eval prints a table and writes JSON to `tests/evals/last-run/` (gitignored).
- CI runs Tier 1 on every push from M6; before that, the reviewer runs it locally and pastes the summary.
- Extraction eval checks: no page with 0 chars unless flagged, reading order monotonic by (page, y), hyphenation errors sampled 20 per paper, and char ranges contiguous across pages.
- Re-anchoring simulation: prepend a header line to `docText` and shift page boundaries by inserting a blank page, then re-run resolution over stored anchors; every anchor must be re-found or explicitly orphaned.

## 8. Reporting template

```
Model: anthropic/claude-...   Prompt: brief@6   Extractor: pdfjs@5.4
Papers: E01 E02 E03 E04 E05 E06 E07 E09 E10
Match rate: 97.1% (was 96.4%)        Range precision: 99.6% (was 99.5%)
Fuzzy share: 8.2%                    False positives: 0
Coverage median: 88%                 Lowest: E05 81%
Unsupported (100 sampled): 1%        Schema retries: 2/10
p50 resolution: 4 ms  p95: 61 ms     Brief p95: 54 s
Cost/paper: $0.031                   Total run: $0.28
Notes: E05 sidebar quotes resolve to the sidebar; acceptable.
```

A run without the "was" column is not a regression run; it is a baseline.
