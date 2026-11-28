# ARCHITECTURE

## 1. Goals and constraints

- Single-user, offline-first Windows desktop app. Files and SQLite are the source of truth.
- The LLM is untrusted input. Every generated claim must be verified against extracted text before it is shown as grounded.
- No server, no accounts, no sync in v1. The only network calls are metadata lookup (Crossref/arXiv), the selected LLM provider, and the one-time local-setup downloads (the runtime from GitHub, the model from Ollama's registry), which carry no paper text.
- v1 has exactly one PDF runtime: pdf.js in the renderer. A Python/Docling worker is a later implementation of the same `ingest` interface, not a parallel path.
- Target library: 30-300 papers (hard warning above 2,000). Target PDF: 1-100 MB, up to 1,000 pages.

## 2. Processes

| Process | Runtime | Responsibility |
|---|---|---|
| Tauri shell | Rust | Window, filesystem, SQLite, network metadata, keychain; job leasing for Rust-owned jobs and the updater are planned (sections 9 and 14) |
| Renderer | WebView2 + React 19 | UI, pdf.js rendering and extraction, LLM calls, anchor resolution, citation rendering, board |
| pdf.js worker | Web worker | PDF parsing and text extraction off the UI thread |
| Python sidecar (not in v1) | CPython + Docling/GROBID | Future `ingest` implementation for hard PDFs; spawned and supervised by Rust, JSON over stdio |

Two runtimes already exist in Tauri (Rust shell + JS renderer); adding Python would add a third packaging and IPC surface for a capability pdf.js mostly provides. The `ingest` interface keeps that door open cheaply.

pdf.js decodes JPX, JBIG2 and CCITT-G4 images and ICC profiles with WebAssembly modules it fetches at render time from the `wasmUrl` the document is opened with; the app serves them from `public/pdfjs/wasm` (filled from `node_modules/pdfjs-dist/wasm` by `scripts/sync-pdfjs-assets.mjs`, gitignored), so without that directory an image-only page above an OCR text layer renders blank. The app's CSP allows it with `script-src 'wasm-unsafe-eval'`, without which those decoders cannot instantiate (the tesseract core is a WebAssembly module too, and it runs in the same policy because a same-origin worker inherits its document's policy).

The local Ollama transport is the one LLM path that runs in the Rust process rather than the renderer, over a loopback endpoint the shell resolves; the shell can also own a private server started from the platform's bundled `ollama` binary, which it downloaded itself (section 8).

Reload survival is the target, not today's behaviour: with no job runner (section 9), the import queue lives in renderer memory, so a reload loses it. Once the queue lands, a job in progress is leased and resumes or is retried, and no long-lived state lives only in JS memory.

Debounced writes never depend on a timer surviving the window: `src/services/pendingSaves.ts` is the single registry, and every autosaving editor registers one `flush`. On the desktop the shell intercepts the main window's close request, runs the flushes with a 2.5 s bound, then destroys the window, so a failing or hanging save can never hold the frame open; the capability `core:window:allow-destroy` is what lets it finish the close (`src-tauri/capabilities/default.json`). The splash window installs nothing because it mounts no editors. A browser flushes on `pagehide`/`beforeunload`, which unload does not wait for, so local note drafts are the restart safety net there.

## 3. Layers and module boundaries

```
+---------------------------------------------------------------+
| app/            router, shell, providers, error boundary       |
+---------------------------------------------------------------+
| features/       library | reader | notes | board | search | settings
|                 one folder per screen; feature code calls services
+---------------------------------------------------------------+
| components/     shared presentational UI (no I/O)              |
+---------------------------------------------------------------+
| services/       typed IPC, pdf extraction, llm, files, export  |
|                 the only place that talks to Tauri or network  |
+---------------------------------------------------------------+
| lib/            pure logic: text, anchor, brief, csl, board    |
|                 no React, no Tauri, no I/O, deterministic      |
+---------------------------------------------------------------+
        |  invoke(cmd, payload) / events
        v
+---------------------------------------------------------------+
| Rust: commands -> db | store | ingest | jobs* | secrets        |
|       SQLite (WAL, FTS5) + filesystem under app data dir       |
+---------------------------------------------------------------+
```

Dependency rule: `lib` imports only `lib`; `services` imports `lib`; `features` imports `services`, `components`, `lib`; `components` imports `lib` and styles. `invoke` appears only in `src/services/ipc.ts`; feature pages import services directly (`src/features/notes/api.ts` is the only per-feature data module, and it calls services too). Rust modules never call Tauri commands; commands call modules.

`jobs*` in the Rust row is planned: no `src-tauri/src/jobs/` module exists yet (no `pub mod jobs`), only the `jobs` table in `0001_init.sql`; section 9 is the design.

The local model path is Rust I/O: thin `commands/local_runtime.rs` and `commands/local_llm.rs` handlers validate the payload, then `src-tauri/src/local_runtime/` owns the portable-runtime download, checksum verification, unpacking and the private server, while `src-tauri/src/local_llm/` owns the HTTP request, response parsing, and status mapping to the resolved loopback endpoint. Nothing else in Rust opens a model connection.

Cross-boundary types are defined once: TS in `src/db/types.ts` and `src/services/contracts.ts`, mirrored by serde structs in Rust. Every command validates its payload with zod on the TS side and explicit checks on the Rust side; responses are parsed with zod too.

## 4. End-to-end data flow

```
PDF file/DOI/arXiv
   -> import command (Rust): validate, hash, copy to sources/<id>/original.pdf, insert source
   -> `job ingest.metadata` in the target flow: Crossref/arXiv or manual, CSL-JSON, cite key
   -> import/extract (renderer), once per PDF:
        pdf.js worker -> items + per-page text
        per-page decision: a page under 100 characters is thin
        optional OCR of thin pages (only when the user asks)
        merge: recognised pages replace their own slice, digital pages shift
        normalize -> segments
        detect sections
        source_fts_body_set (Rust): sources/<id>/search-body.txt + source_fts.body
        extraction cache (Rust): sources/<id>/text.json + layout.json
   -> `job brief.generate` / `job brief.anchor` in the target flow: LLM -> zod -> brief.json, then anchors rows -> coverage
   -> UI: reader, click-to-jump, annotations, notes, board, export
```

The `job` labels are the design of section 9. No job runner exists yet: the import command and the renderer's import queue run these steps inline, and a brief is generated in the renderer, with no `jobs` row written.

Extraction is cached, not repeated: a stored paper opens from `text.json`/`layout.json` and pdf.js runs only when the cache misses or its key is stale, so a second open never re-parses the PDF. The import queue writes the same entry, and the density warning and the search body read that one extraction instead of a second one.

## 5. Ingest pipeline

1. **Intake.** Accept a path from drag-drop or file dialog, or a DOI/arXiv/URL string. A URL over 8,192 characters (`MAX_IMPORT_URL_LENGTH` in the renderer) is refused before any request, because pre-signed publisher asset URLs carry a session token, signature and tracking parameters and exceed 2 KiB, while 8 KiB still bounds the input. Reject > 200 MB and non-PDF magic bytes. Read in 1 MB chunks, computing SHA-256 while copying to a temp file under `sources/.incoming/`.
2. **Identity.** `id = uuidv7()`. Move temp file to `sources/<id>/original.pdf` atomically (`rename` on the same volume). Insert `sources` + `source_files`.
3. **Duplicate check.** SHA-256 match -> stop and offer "Open existing / Import anyway as copy". DOI match on a different hash -> link as another `source_files` row or merge (user choice).
4. **Metadata.** Try PDF `/Info` and XMP; scan page 1-2 text for DOI/arXiv patterns; call Crossref (`https://api.crossref.org/works/<doi>`) or arXiv Atom. Normalise into CSL-JSON, derive searchable columns, generate `cite_key`. On failure, insert with `title = filename`, flag `metadata_incomplete`, open the edit form.
5. **Extraction.** `loadExtraction` (`src/services/pdf/extractionCache.ts`) reads the source's `text.json`/`layout.json` first; only on a miss does `extractPdf` run in a worker: `getDocument({ data, disableAutoFetch: false })`; per page `getTextContent()`. For each item compute bbox from `Util.transform(viewport.transform, item.transform)` and `item.width/height`, convert to top-left PDF points. Items keep `str`, page, bbox, font name, font size. The parsed result is written back through the cache, so the next open reads it instead. A reopen looks for the OCR-composed version first (`pdfjs-dist@6.v1+ocr:tesseract/v1`) and then the extractor's own, so an OCR-merged entry is a hit rather than a re-extraction. The per-page decision is each page's own range length: under 100 characters (`MIN_CHARS_PER_PAGE`) the page is thin, the same count `E_PDF_NO_TEXT` reports, and a thin page is what the OCR action later offers to recognise.
6. **Assembly.** Sort items by page, then y, then x. Join within a line with a space when the horizontal gap exceeds `0.25 * avgCharWidth`; start a new line when `abs(y - lastY) > 0.5 * fontSize`; join lines with `\n`, inserting a dehyphenation marker when the line ends in `-` and the next starts lowercase. The assembled `docText` is the original coordinate system for all char offsets.
7. **Normalisation.** `normalize(docText)` produces `norm` plus a segment map back to original offsets (section 6).
8. **Sections.** `detectSections({ items, docText, norm, segments })` uses font-size/weight outliers and numbering patterns, returns a tree of ranges in original offsets. Fallback: one section per page.
9. **Persist.** The import queue extracts once (density check, search body and cache share the result) and, only when the job was a fresh `imported` outcome, calls `source_fts_body_set`. That Rust command strips control characters, caps the text at 8 MiB, writes the durable copy to `sources/<id>/search-body.txt`, and updates `source_fts.body`; it never rewrites `sources`. The same extraction is written to the structured cache, `sources/<id>/text.json` and `layout.json` (section 12), and the reader opens from those files instead of re-parsing the PDF. `sections` are still detected in the renderer per open and are not persisted. On each launch, after `app:ready`, `sources_fts_backfill` re-reads `search-body.txt` for every live source and re-indexes it, without re-opening PDFs. This heals a body stored by an earlier session; a paper imported before `search-body.txt` existed has no copy and stays title/abstract-only.
10. **Finish.** Set source status `ready` (or `needs_attention` with warnings) and emit `source:updated`; releasing a job belongs to the planned queue (section 9), which does not run yet.

Extraction warnings are user-visible: `low_text` (< 100 chars/page average), `encrypted`, `no_text_layer` (likely scanned), `partial` (some pages failed), `timeout`. `no_text_layer` is a warning, not a failure: the paper stays readable, the reader shows the character and page counts, and "Recognise text" adds a text layer from the page images (section 11).

### 5.1 OCR stage

Text recognition is a user action, never part of import: it renders each thin page, recognises it, and replaces only that page's slice of the extraction. The engine is tesseract.js 7 driven by `src/services/ocr/engine.ts`, which starts tesseract's own worker from the page and serialises pages through a queue; it is deliberately not wrapped in a second worker, because a tesseract worker nested inside a dedicated worker cannot resolve its runtime assets in the packaged WebView2 (BL-OCR). Its runtime is copied from `node_modules` into `public/ocr/` by `scripts/sync-ocr-assets.mjs` before dev and build — 14.1 MiB in total: the worker, three LSTM WASM core variants and `eng.traineddata.gz` (2.95 MB) — so nothing is fetched at runtime. Pages rasterise at 300 dpi (an A4 page near 8.7 Mpx) and take roughly 4 s each on a dense page on the reference machine. One page is processed at a time; cancellation is checked between pages, and because tesseract cannot stop mid-page the page in flight finishes and its result is discarded. A cancelled or failed run applies nothing, and a finished one replaces the session's extraction and is written back to the cache, so the next open does not re-recognise.

**Contracts.** Within a page, words joined by one space make a line and lines joined by `\n` make the page text; pages joined by `\n` make `docText`, the pdf.js extractor's own rule. Geometry is one `LayoutItem` per line in PDF points with a top-left origin, converted from the bitmap by dividing by the dpi scale and clamped to the page box; word boxes stay page-local and separate, for the selectable text layer. A recognised page's range records `origin: 'ocr'`; digital pages keep `origin: 'text'` and their items, shifted by the changed page lengths.

**Known limits.** Reading order is two-column only when one gutter is confident on both sides; a full-width block crossing both columns makes the page ambiguous and forces the whole page to top-down order, which interleaves the two columns. A merge re-anchors the stored annotation anchors through `annotation_reanchor`, moving the anchor row and the painted page and rects together, so a highlight follows its quote across the changed pages; an annotation whose quote the new text cannot re-find is marked `method = 'orphan'` with `orphaned_at`, and the annotations list flags it for "Locate manually" rather than moving it silently. The writes are best effort: a failed one leaves that highlight at its old geometry and is counted in the status line.

## 6. Text model and normalisation

Original offsets index `docText` exactly as assembled. Layout items carry `charStart`/`charEnd` in that space, so any original range maps to page + items.

```ts
// src/lib/text/normalize.ts
export interface NormalizedText {
  norm: string;
  /** Each produced normalised run and the original run it came from. */
  segments: MappingSegment[];
}
export interface MappingSegment {
  normStart: number; normEnd: number; // end-exclusive
  origStart: number; origEnd: number; // end-exclusive
}
export function normalize(raw: string): NormalizedText;
export function origRangeFor(
  range: { start: number; end: number },
  segments: MappingSegment[]
): { start: number; end: number };
```

Rules, applied in order, each emitting a segment:

1. NFKC per code point. Expanding compatibility forms (ligatures, full-width) produce one segment covering the original code point.
2. Ligature expansion for `fi fl ffi ffl` when NFKC did not already do it; same segment rule.
3. Soft hyphen U+00AD removed, merging adjacent segments.
4. Hyphen + newline rejoin: `([a-z])-\r?\n([a-z])` -> concatenation, one segment spanning both sides. Also handles an em/en dash at line end only when it is a genuine hyphenation break (lowercase both sides).
5. All whitespace runs (spaces, tabs, newlines, NBSP) -> single space U+0020.
6. Quote unification: U+2018/U+2019/U+201B/U+2032 -> `'`; U+201C/U+201D/U+201E/U+2033 -> `"`.
7. Dash unification: U+2010..U+2015, U+2212 -> `-`.
8. Trim leading/trailing whitespace.

The map is a segment list rather than a per-character array because NFKC and ligature expansion are one-to-many; mapping a matched range back must expand to whole original segments, never split a ligature. `origRangeFor` binary-searches segments and returns the union of overlapping original ranges. Composed with the layout item char ranges, this is the normalized-range -> `{page, item, bbox}` index the resolver and overlay consume.

## 7. Anchor resolution

The LLM returns quotes and an optional page hint. The page hint is a tiebreaker only: it may rank candidates but may never reject a match or create one.

```ts
// src/lib/anchor/types.ts
export type AnchorMethod = 'exact' | 'fuzzy' | 'context' | 'orphan';
export interface AnchorRect { page: number; x: number; y: number; w: number; h: number } // points, top-left
export interface AnchorMatch {
  page: number;
  rects: AnchorRect[];
  charStart: number; charEnd: number; // original offsets
  quote: string;
  prefix: string; suffix: string;   // 32 original chars each, whitespace-collapsed
  method: AnchorMethod;
  confidence: number;                // exact 1.0, fuzzy = similarity, context 0.75, orphan 0
}

// src/lib/anchor/resolve.ts
export function resolveQuote(
  doc: DocIndex,          // norm, segments, layout, pageAt(offset)
  quote: string,
  opts?: { pageHint?: number; minSimilarity?: number } // default 0.90
): AnchorMatch | null;
```

### 7.1 Exact pass

`q = normalize(quote).norm`. Find every `indexOf(q, pos)` occurrence (cap 50). If any, rank by `abs(pageAt(start) - pageHint)` (no hint: 0) then position; method `exact`, confidence 1.0. Multiple identical quotes are ambiguous: the earliest is kept and the tie count is added to the brief's warnings. The UI can re-run an exact search to show other occurrences without storing them.

### 7.2 Fuzzy pass

Triggered only when exact finds nothing.

```
qt       = tokens(q)                    // {text,start,end}, lowercased? no: case preserved
if qt.length < 4: full-scan fallback over norm with banded Levenshtein
seeds    = occurrences of qt[0..3] joined by \u0001 in doc token stream
for each seed at token index i, max 200 seeds:
  for factor in [0.8, 0.9, 1.0, 1.1, 1.2]:
    j    = i + round(qt.length * factor)
    win  = norm.slice(tokens[i].start, tokens[j-1].end)
    sim  = 1 - levenshtein(q, win) / max(q.length, win.length)
    keep best sim >= 0.90
```

Levenshtein is banded at `ceil((1 - 0.90) * maxLen)` and aborts over budget. Tie-break by similarity, then page hint distance, then earliest position. Method `fuzzy`, confidence = similarity rounded to 3 decimals. Cap quote input at 60 words / 500 chars; longer quotes are rejected at brief validation, not resolved.

### 7.3 Range to rectangles

```ts
// src/lib/anchor/rects.ts
export function rectsForRange(layout: PaperLayout, start: number, end: number): AnchorRect[];
```

Select items where `item.charEnd > start && item.charStart < end`; group by page and line (`new line` when `abs(y - prevY) > 0.5 * fontSize`); per group union the boxes `[x, y, x+w, y+h]`; add 1 pt padding. Coordinates are PDF points with top-left origin, so the overlay scales by `viewport.scale` without re-deriving text positions.

### 7.4 Stored anchor

`{ sourceId, page, rects, quote, prefix, suffix, method, confidence, charStart, charEnd, sectionId }`. Prefix/suffix are taken from original text around `charStart`/`charEnd` with whitespace collapsed, so they can be searched in a re-extracted document.

### 7.5 Re-anchoring

Runs per source after re-extraction or an extractor version change:

1. Exact quote in the new normalised text.
2. Prefix/suffix context: find the 32-char prefix exactly; within `expected_len * 1.5` chars of its end, find the suffix; fuzzy-compare the middle; accept >= 0.90 inside the window.
3. Otherwise mark `method = 'orphan'`, `orphaned_at = now`, clear rects. The claim stays visible with a warning and "Locate manually" action. Never delete a claim because its anchor failed.

Stored annotation anchors are written back through the `annotation_reanchor` command, which moves the anchor row and the annotation's painted page and rects in one transaction; a quote that cannot be re-found is orphaned the same way (`method = 'orphan'`, `orphaned_at` set) instead of leaving stale rectangles over the new text. The reader wiring follows in the same task.

Report: `{ exact, fuzzy, context, orphaned, total }` shown after re-extraction.

### 7.6 Coverage

`coverage = resolvedClaims / totalClaims` where resolved means `method != 'orphan'` and confidence >= 0.90. A claim with multiple quotes counts as resolved only if all its quotes resolve; the UI can show partial. Below `GROUNDING_WARN = 0.8`, the badge turns amber, a banner explains which sections are weak, and "Regenerate section" is offered.

## 8. Brief generation

```ts
// src/services/llm/provider.ts
export interface ModelInfo { id: string; label: string; contextTokens: number; inputUsdPerMTok: number; outputUsdPerMTok: number }
export interface CompletionRequest {
  model: string;
  system: string;
  user: string;
  maxOutputTokens: number;
  temperature: number;      // briefs use 0
  signal?: AbortSignal;
}
export interface CompletionResult {
  text: string;
  usage: { inputTokens: number; outputTokens: number };
  finishReason: 'stop' | 'length' | 'error';
}
export interface LlmProvider {
  id: 'anthropic' | 'openai' | 'google' | 'mock' | string;
  models(): ModelInfo[];
  complete(req: CompletionRequest): Promise<CompletionResult>;
  completeStream?(req: CompletionRequest, onDelta: (s: string) => void): Promise<CompletionResult>;
}
```

`buildBriefPrompt(source, sections, opts)` lives in `src/services/llm/prompts.ts`, reads `prompts/brief.vN.md`, and inserts the abstract (the stored one when non-blank, else the top-level `abstract` section, else `Unknown`) as its own block (`brief@4` onward) plus section text with explicit section ids, detected roles and char ranges (roles and ranges are shown to the model as context, never trusted on return). `PROMPT_VERSION = 'brief@6'`. `docs/BRIEF.md` is the reference for the fields, the grounding contract, the claim-kind rules and the study-type and tag taxonomy.

**Prompt budget.** The section part of a prompt is capped as a total, not per section. `DEFAULT_TOTAL_CHAR_BUDGET` is 96,000 characters (eight sections at the old 12,000 cap); `allocateSectionChars` in `src/lib/brief/promptBudget.ts` splits it with a 2,000-character floor and a 12,000-character ceiling per section. When every section's length fits, every section keeps its text. Otherwise each non-empty section is reserved its floor and the remaining characters are shared in proportion to each section's headroom above its floor, with the integer remainder handed out one character at a time in input order; when the floors alone exceed the budget no allocation exists and the call fails as `E_LLM_CONTEXT`. A provider may set `promptBudget.contextTokens`, a conservative provider-level floor for the smallest window any of its models serves (Anthropic 200,000, Google 1,000,000, OpenAI and OpenCode Go 128,000, Ollama its real 8,192 `numCtx`): the pipeline subtracts the output budget and an estimated 1,500-token prompt overhead, allocates what is left, then preflights the assembled prompt against the same window and throws before any request. Per-model context values are future work; the totals, floors and ceilings are part of prompt assembly, so changing any of them needs a `PROMPT_VERSION` bump.

**Long mode.** `BriefGenerationMode` (`mode` on `generateGroundedBrief`) is `'auto' | 'single' | 'per-section'`; `'auto'` is the default and switches to the per-section path only when the single-call allocation cannot be made (`E_LLM_CONTEXT`), never for a document that fits. `'per-section'` (`src/services/brief/long.ts`) sends one promptable section per call through `prompts/brief.long.v2.md` at temperature 0 with 2,000 output tokens, retries a failing section once, skips a section that fails twice while keeping the rest, and fails the brief as `E_BRIEF_INPUT` only when every section was skipped; a section whose first answer stops at the output limit (`finishReason: 'length'`) is skipped at once as `E_LLM_TRUNCATED`, because a retry under the same budget truncates again. Then one `brief@6` synthesis call over the kept summaries and claim texts supplies `tldr`, `overview`, `tags`, terms and open questions. A single section over 12,000 characters is still truncated there, recorded in `truncation`. Long briefs store `promptVersion = 'brief-long@2'`, and because the version is part of `(contentHash, promptVersion, model)` their cache entry is separate from the `brief@6` one.

Output schema (zod, in `src/lib/brief/schema.ts`):

```ts
{
  tldr: string,                                   // <= 60 words
  overview?: {                                    // optional
    contribution: string,                         // <= 40 words
    researchQuestion?: string | null,             // <= 40 words
    studyType: StudyType,                         // closed list, docs/BRIEF.md section 5
    dataAndSetting?: string | null                // <= 40 words
  },
  tags?: string[],                                // <= 8, a study type or title/abstract/section term
  sections: [{
    sectionId: string,                            // must exist in the section tree
    summary: string,                              // <= 80 words
    claims: [{
      id: string,
      text: string,
      kind: 'method' | 'result' | 'claim' | 'limitation',
      metric?: string, value?: string, comparison?: string, // result only, from the quote
      quotes: [{ text: string, page?: number }]   // 1-3, each <= 60 words / 500 chars
    }]
  }],
  terms: [{ term: string, definition: string }],
  openQuestions: string[]
}
```

Validation failures are not retried blindly: the answer is first offered to the salvage pass (`src/lib/brief/salvage.ts`), which never relaxes a rule and repairs or drops only the offending items. A short quote that occurs verbatim is widened to its enclosing sentence, an over-long quote is trimmed, an unusable quote and a claim left without one are dropped, an unknown or duplicate section is dropped, and an unquoted number costs the claim's `metric` and `value` rather than the claim. The pass reports what it changed as reader-facing notes in `brief.warnings` (app-written, at most 16 lines of 300 characters, counts and section ids only, never paper text), kept per section so a regeneration can replace one section's note. When no section was lost and the dropped claims stay within `max(1, floor(inputClaims * 0.1))` (`isLittleLoss`), the repaired brief is accepted without a second paid call. Otherwise one retry appends the strict failing lines ("Your previous output failed validation: ..."), both attempts are salvaged, and the answer that kept more claims (then more quotes) wins; output that cannot be repaired twice ends as `E_LLM_SCHEMA` with a "Try again" action.

`brief@6` also checks semantics that shape alone cannot, but only when generation passes the grounding text (the hosted path and the local per-section runner): a `result`'s quotes must report an outcome (`E_BRIEF_KIND`), every number in `metric` or `value` must appear in a quote (`E_BRIEF_NUMBER`), and every tag must be a study-type value or occur in the title, abstract or section text (`E_BRIEF_TAG`). These fail like a shape error and take the same salvage-then-retry path; the `E_BRIEF_*` codes are validation issues, while the brief-level failure stays `E_LLM_SCHEMA`.

**Back matter.** Prompt assembly drops what `detectSections` marked back matter before ids, grounding text and calls are built, so the hosted and local runners see the same sections. Roles come from the number-stripped heading in English or Finnish; a subsection inherits its parent's role, and after an appendix in the second half of the document any section whose title names no body role is back matter too. `withoutBackMatter` in `src/lib/text/sections.ts` keeps the abstract and front matter (and a `references`, `acknowledgments` or `annex` kind still counts as back matter when a role is absent), and refuses to filter when nothing would remain or the dropped ranges exceed 60% of the characters, because then the outline is likelier wrong than the paper mostly bibliography. The excluded ranges stay in the section tree for navigation, and the reader notes that references and appendices were not summarised.

Caching: brief JSON stored at `sources/<id>/brief.json` and indexed in `briefs`; key `(contentHash, promptVersion, model)`. `contentHash = sha256(normText + "\u0000" + sectionRanges.join(","))` so a re-extraction invalidates; from `brief@4` the abstract string that enters the prompt (stored when non-blank, else the top-level `abstract` section, else empty) is part of the hash too, so an abstract edit produces a new brief. Token usage is stored per brief; the cost estimate is derived at display time (section 10).

**Local provider.** Ollama is chosen explicitly in Settings and is keyless. The transport, anchoring, caching and `E_LLM_*` codes are shared with every other provider; prompt assembly and validation follow the provider's prompt profile (below). `LlmProvider` carries an optional `promptBudget`, and the local adapter sets it to 2000 characters per section and 2500 output tokens so one brief fits the model's 8k context; hosted providers keep the 12000-character section budget and the pipeline's output budget. The shell resolves the endpoint: an Ollama already answering on `127.0.0.1:11434` is used as-is, otherwise the app starts the downloaded `ollama` binary for the platform with `serve` on a private loopback port (`11435`-`11445`, or an OS-assigned one) with `current_dir` at the executable, `OLLAMA_HOST=127.0.0.1:<port>`, `OLLAMA_MODELS=<local data>/models`, `OLLAMA_NO_CLOUD=1`, `OLLAMA_CONTEXT_LENGTH=8192`, `OLLAMA_KEEP_ALIVE=5m`, `OLLAMA_MAX_LOADED_MODELS=1` and `OLLAMA_NUM_PARALLEL=1`, no console window on Windows, discarded output, and the child killed on app exit. The selected model is pulled separately with `POST /api/pull`, which streams NDJSON progress. Each attempt is one `POST /api/chat` to the resolved endpoint with `stream: false`, `format: "json"`, `think: false`, `temperature: 0`, `seed: 42`, `keep_alive: "5m"`, `num_ctx: 8192` and `num_predict` set to the budget, under a 600 s timeout. There is no token streaming: the pane shows a loading state until a validated brief is ready. No automatic fallback exists; a missing hosted key stays an actionable "add a key" state rather than a silent switch to Local. The reader does offer an explicit "Use local model instead" action for a missing or rejected key, which saves the Local provider and opens the Settings setup card when the local model is not ready; nothing else changes the provider.

**Local prompt profile.** Hosted providers keep `prompts/brief.v6.md` (`brief@6`): one call per brief, with verbatim quote text. A provider with `promptProfile: 'local'` uses `prompts/brief.local.v3.md` (`brief-local@3`): each section is rendered with its detected role and numbered sentences (`[1] ...`), and the model returns `cites` (1-3 sentence numbers) instead of quotes; the app copies the cited sentences verbatim into `quotes` before validation, and a `result` may add `metric`, `value` and `comparison` copied from those sentences. The local runner calls the model once per section, sequentially, validates each section against that section's text (so `E_BRIEF_KIND` and `E_BRIEF_NUMBER` run as on the hosted path), and skips a section that fails twice; successful sections merge in input order with claim ids scoped to their section (`s1:c1`). Terms and open questions are deduped and capped, then one synthesis call (`prompts/brief.local.synthesis.v2.md`) writes the paper-level `tldr` (<= 60 words), `overview` and `tags`, falling back to the first section's tldr and then its summary. The merged brief is validated once against title, abstract and section text, with a drop-invalid-extras policy: an invalid tag array is dropped and the merge retried, then an invalid `overview`, so a stray tag or an odd overview never fails a runnable brief. Usage and attempts sum every call, including failed ones. Local briefs store `promptVersion = brief-local@3`, so the cache key `(contentHash, promptVersion, model)` never collides with a hosted brief, and either prompt file bumps the shared version.

## 9. Job queue

**Status: planned.** No `src-tauri/src/jobs/` module exists, and nothing claims, leases or completes a job: the `jobs` table in `0001_init.sql` (with its kind CHECK) has no writer, and `merge` only moves existing rows to the keeper. Import, metadata lookup, brief generation and backup run inline in commands and the renderer today (sections 4, 5 and 12). The queue below is the target design, kept because the table and the split-consumer shape are already fixed.

One SQLite-backed queue, two consumers:

| Owner | Kinds |
|---|---|
| Rust runner | `ingest.copy`, `ingest.metadata`, `backup.create`, `maintenance.purge` |
| Renderer runner | `ingest.extract`, `brief.generate`, `brief.anchor`, `reanchor.source`, `export.citation`, `export.bibliography` |

Claiming uses a lease so a crashed window does not wedge the queue:

```sql
UPDATE jobs SET status='running', attempts=attempts+1, lease_until=?, started_at=?
WHERE id = (
  SELECT id FROM jobs
  WHERE status='queued' AND kind IN (/* owner's kinds */)
  ORDER BY priority ASC, created_at ASC LIMIT 1
) AND status='queued' RETURNING *;
```

- Poll on startup and on `jobs:queued` event; a 2 s fallback tick catches lost events.
- Lease 60 s for LLM (renewed by heartbeat), 10 min for extraction of large PDFs. Expired leases return to `queued` if `attempts < max_attempts`.
- Concurrency: Rust 2, renderer 1 extraction, 3 LLM calls, 1 anchoring pass.
- Cancellation sets `status='cancelled'`; handlers check an `AtomicBool` / `AbortSignal` at page and chunk boundaries.
- Progress is `0..1` written at most every 250 ms and emitted as `job:progress`; failures store `error_code` and a user-safe message.
- Idempotency: each handler checks whether its output already exists for the same key (file present, brief cached) before doing work.

## 10. Hashing and caching

| Hash | Input | Used for |
|---|---|---|
| `fileSha256` | PDF bytes | Duplicate detection, integrity, re-extraction trigger |
| `extractHash` | `sha256(extractorVersion + NUL + fileSha256)` | Cache `text.json`/`layout.json` (section 12) |
| `contentHash` | normalised text + section ranges | Brief cache, anchor validity |
| `promptVersion` | `brief@N` (hosted) or `brief-local@N` (local) | Cache key |

Cache invalidation is explicit and visible: changing the model or prompt version produces a new brief row; the old one is retained for comparison until purged.

**Cost estimate.** Brief cost is derived at display time from the stored token usage, summed over every attempt including failed ones, and a list-price table keyed by model (as of 2026-11-22). It is not persisted: `briefs.cost_usd` stays reserved for a later persisted-totals feature. A later price-table change re-prices old briefs on display.

**Monthly budget.** The reader checks the configured `monthlyBudgetUsd` before every generation path (Generate, Regenerate, Regenerate section, Run with provider). When it is above zero, `brief_usage_month` is read once per session and priced with the same table; the snapshot is dropped after a brief is successfully stored (a run or a section regeneration), so the next check sees the usage it just added, while a failed run leaves the snapshot alone. Rows are grouped by `(provider, model)` and only metered providers count: `mock` and `ollama` run locally and `opencode` is a subscription, so their tokens are skipped instead of being priced against a model id that may also be sold per token. A row stored before `briefs.provider` existed reports `null` and keeps the old model-priced estimate. A metered model with no listed price contributes zero dollars but its calls still count. Usage is accumulated per brief row, so a section regenerated with a different provider overwrites the row's provider and the whole row is attributed to the latest one. Reaching the budget refuses the run with `E_LLM_BUDGET` before the provider is called; a zero budget means no limit, and Settings shows the month's estimated spend and call count. The check lives in the renderer beside the generation pipeline, not in a command, because it needs the resolved provider and the user-facing refusal.

## 11. Error taxonomy

| Code | Cause | Retry | User action |
|---|---|---|---|
| `E_IO` | Read/write/copy failure, disk full | No | Check disk, retry |
| `E_PDF_ENCRYPTED` | Password-protected PDF | No | Remove protection externally |
| `E_PDF_CORRUPT` | pdf.js parse failure | No | Re-download |
| `E_PDF_NO_TEXT` | < 100 chars/page, likely scanned | No | Warning; "Recognise text" adds a text layer from the page images, and the paper stays readable |
| `E_PDF_TOO_LARGE` | More than 1,000 pages; the renderer refuses it before the page loop runs | No | Split the document, or open it in another reader |
| `E_PDF_TIMEOUT` | Extraction > 5 min | 1 | Try again, or split file |
| `E_METADATA_NOT_FOUND` | No DOI/Crossref/arXiv hit | Yes (later) | Add details manually |
| `E_METADATA_RATE_LIMIT` | 429 from Crossref/arXiv | Yes, backoff | Automatic |
| `E_METADATA_UPSTREAM` | Crossref/arXiv fetch failure, retry exhaustion, or unusable body after internal retries (3 attempts, 1 s/2 s), or a refused/failed URL download (403, 429, timeout); v1 collapses the planned `E_METADATA_NOT_FOUND` and `E_METADATA_RATE_LIMIT` into this code | Yes, internally | Try again later, add details manually, or open the page in a browser and import the saved file |
| `E_LLM_AUTH` | Missing/invalid key | No | Open provider settings |
| `E_LLM_RATE_LIMIT` | Provider 429 | Yes, jittered backoff | Automatic |
| `E_LLM_TIMEOUT` | No response in 120 s (600 s for the local provider) | 1 | Try again |
| `E_LLM_SCHEMA` | Invalid brief JSON after retry | No | Regenerate, switch model |
| `E_LLM_TRUNCATED` | Answer hit the output limit and failed validation; not retried because the same budget truncates again | No | Retry with a larger budget, or switch to a model with a larger output limit |
| `E_LLM_CONTEXT` | Even the per-section path cannot start; `mode: 'auto'` already fell back to it | No | Try a model with a larger context window |
| `E_LLM_BUDGET` | Estimated monthly spend reached the configured budget; checked before Generate, Regenerate, Regenerate section and Run with provider | No | Raise the budget in Settings, or wait until next month |
| `E_ANCHOR_UNRESOLVED` | Quote not found | No (per quote) | Claim marked ungrounded |
| `E_VALIDATION` | Bad IPC payload | No | Bug; logged |
| `E_DB` | SQLite failure | Sometimes | Restart, backup |
| `E_EXPORT` | Renderer/exporter failure | No | Copy metadata manually |
| `E_NOT_FOUND` | Command or target does not exist; includes an unknown IPC command in browser mode | No | Check the target; a bug if the command should exist |
| `E_INTERNAL` | Unparseable payload or invariant break; never exposes content | No | Bug; logged locally |

Each error is `{ code, message, details? }`; there is no `retryable` field, so the third column above describes the intended handling, not the payload. The command layer implemented today emits `E_VALIDATION`, `E_IO`, `E_NOT_FOUND`, `E_INTERNAL`, `E_METADATA_UPSTREAM`, `E_PDF_CORRUPT` (URL import rejects a response that is not a readable PDF), and `E_PDF_NO_TEXT` (the density check flags fewer than 100 characters per page as likely scanned, and the reader offers "Recognise text" instead of treating it as a failed import; `src-tauri/src/error.rs`); the remaining codes are the planned per-feature surface, except `E_PDF_TOO_LARGE`, which the renderer's extractor emits before the page loop and no command produces. Messages are written for the user, not the developer. A redacted local log now records developer detail (`src-tauri/src/logging.rs`, section 14): `E_IO` and `E_INTERNAL` command errors write their code and a fixed sentence, never the user-facing message, which may name a path or file; migrations, backups, the purge, and startup write ids, counts, versions and durations. There is still no diagnostics bundle and no in-app log viewer or tail, so the "logged" entries in the table above describe what is written, not what the UI can show.

**Local provider outcomes.** The Rust transport reports expected local states as structured outcomes rather than errors: `notRunning`, `modelMissing`, `timeout`, and `upstream`. The renderer maps `notRunning`, `modelMissing`, and an unusable answer (`upstream`) to `E_LLM_UPSTREAM`, and the 600 s stop to `E_LLM_TIMEOUT`. The `modelMissing` message carries the command to run, `ollama pull <model>`, so the error is actionable without opening external docs.

**Local setup failures.** Runtime download, checksum, unpack, service start and model pull failures are command errors with fixed user-facing sentences (`E_INTERNAL` for a failed operation, `E_VALIDATION` for a rejected argument), distinct from the `E_LLM_*` taxonomy that covers generation; they carry no URL, response body, or prompt text.

## 12. Disk layout

```
%APPDATA%\researchSpace\            (Tauri appDataDir)
  researchspace.db                   SQLite, WAL
  researchspace.db-wal / researchspace.db-shm
  sources\
    01J9Z...\
      original.pdf
      search-body.txt               plain UTF-8 text layer copied into source_fts.body by source_fts_body_set
      text.json                     extraction cache, text half: { extractHash, extractorVersion, payload: { extractorVersion, docText, pages, warnings } }
      layout.json                   extraction cache, layout half: { extractHash, extractorVersion, payload: { pageCount, pages, items } }
      brief.json                    { promptVersion, model, contentHash, brief, warnings, coverage, usage }
  exports\
    2026-11-21-library.bib
  backups\
    researchspace-backup-20261121-101500\
      researchspace.db              consistent snapshot of the database (`VACUUM INTO`)
      sources\                      the whole store tree, one directory per source
      backup.json                   format, createdAt, schemaVersion, appVersion, sources
  logs\
    app-2026-11-21.log              redacted local log, one file per UTC day; seven kept, 1 MiB per day, never in a backup
  cache\
    crossref\<doi-hash>.json        planned metadata cache (not written yet); lookups are not cached to disk today
```

`text.json` and `layout.json` are one cache entry: both carry the same `extractHash` and `extractorVersion`, and the key is `sha256(extractorVersion + "\0" + sources.content_hash)`, where `content_hash` is the original PDF's SHA-256, computed in Rust. The caps apply to the serialised envelope: 16 MiB for `text.json`, 64 MiB for `layout.json`. `layout.json` is written first and `text.json` last, so `text.json` is the commit marker; a crash between them leaves a miss. A hit needs both halves, both parse, their hashes agree, and that hash is the expected one; anything else is a whole miss that the next extraction overwrites. Rust treats `payload` as opaque JSON; the renderer's zod schemas own it.

```
%LOCALAPPDATA%\researchSpace\       (Tauri appLocalDataDir)
  runtime\ollama\installed.json     version marker; executable path relative to runtime\ollama
  runtime\ollama\<version>\ollama.exe     Windows: the unpacked runtime and its libraries
  runtime\ollama\<version>\ollama         macOS: flat bundle, binary and dylibs together
  runtime\ollama\<version>\bin\ollama     Linux: bin/ollama with lib\ollama\ beside it
  models\                           model blobs pulled for the managed server
```

The runtime and model blobs live under the app local data directory, not in SQLite: the database and its backups never include them, and uninstalling the app leaves them in place unless the user removes that directory. An external Ollama keeps its models in that install's own store.

Paths are always derived from ids, never from user filenames. Deletion is soft in SQLite (`deleted_at`); purging deleted papers is a user-initiated command (`maintenance_purge`, Settings → Storage) today because v1 has no runner (ADR-014), and `source_delete` stays soft.

**Backup deviation (M6-03).** A backup is a plain directory (`researchspace.db` + `sources/` + `backup.json`), not a zip: no archive dependency was permitted for this build. Create snapshots the database with `VACUUM INTO` and builds into a staging folder before renaming it into place, so a failure leaves no half-written backup. Restore validates the archive, stages a copy and runs `quick_check` on the staged database before touching live data, closes the database (Windows will not rename an open file), moves the live files into a kept `pre-restore-*` safety folder, installs the staged files, reopens with forward migrations, and puts the previous library back if the reopen or a migration fails.

## 13. Performance

| Concern | Approach | Budget |
|---|---|---|
| PDF rendering | Render only visible page +/- 1; canvas DPR capped at 2; recycle canvases | Scroll at 60 fps with 20 rendered pages |
| Large PDFs | Stream text extraction page by page; cap worker memory. A desktop import has no renderer bytes before the import command, so the 1,000-page limit is enforced at extraction and the reader names it on open; warns above 800 pages | 200 MB / 1,000 pages extracts < 90 s |
| Text size | Normalised text of a 30-page paper ~80-120 KB; page text kept only in files | Reader open < 300 ms warm |
| Anchor pass | Single pass per brief; exact `indexOf` first; fuzzy capped at 200 candidates | p95 < 150 ms per claim |
| Library list | Virtualised rows; paginated/keyset queries. Sortable by last read, with never-read rows last in both directions | 2,000 rows scroll smoothly |
| Search | FTS5, `bm25()`, snippet(); prefix index on metadata | < 200 ms on 2,000 papers |
| Board | React Flow with `onlyRenderVisibleElements`, positions debounced 250 ms | 200 nodes drag >= 50 fps |
| Brief streaming | Optional token streaming into the pane; final validation only at end | First text < 3 s after request |
| SQLite | WAL, `synchronous=NORMAL`, `busy_timeout=5000`, indexes per DATA-MODEL | - |

## 14. Security and privacy

- **Keys.** Stored in the OS keychain via the `keyring` crate (Windows Credential Manager), behind a `KeyStore` trait so a portable encrypted vault (tauri-plugin-stronghold) can replace it later. Stronghold requires an app password and adds unlock friction; keyring is chosen for v1. Trade-off: same-user malware can read the secret, as with any app using Credential Manager; the vault is not in the DB or settings.
- **Content Security Policy.** `src-tauri/tauri.conf.json` sets a policy on every built page: `script-src 'self' 'wasm-unsafe-eval'` with no `'unsafe-inline'` and no `'unsafe-eval'` (Tauri hashes the inline boot scripts in `index.html` at build time), `style-src 'self' 'unsafe-inline'` because React and the flow board set `style` attributes, and Tauri's asset hashing is disabled for that one directive — a nonce or hash in `style-src` makes `'unsafe-inline'` ignored. `worker-src 'self' blob:` carries the pdf.js worker and tesseract's `workerBlobURL`; `img-src 'self' data: blob:` covers canvas-encoded previews; `object-src`, `frame-src`, `base-uri` and `form-action` are `'none'`. `connect-src` is `'self' ipc: http://ipc.localhost` plus the three fixed provider endpoints (`api.anthropic.com`, `api.openai.com`, `generativelanguage.googleapis.com`) and `https:` only because the OpenAI-compatible provider's base URL is user-configurable (`src/services/llm/openai-compatible.ts` posts from the renderer with the global `fetch`); metadata lookups to `api.crossref.org` and `export.arxiv.org` run in Rust and never touch the webview. `devCsp` is the same policy relaxed for the Vite dev server (inline preamble, HMR websocket at `localhost:5173`), because dev pages are not hashed. No telemetry, no analytics, no crash upload.
- **Local model.** The runtime and model are downloaded in the Rust shell, outside the webview CSP allowlist: the runtime from the pinned official release as a `.zip`, `.tar.gz` or `.tar.zst` depending on the platform, each with its own pinned byte count and SHA-256, and accepted only when both match; the model through the loopback pull, whose blobs Ollama verifies by digest. Only the runtime download follows redirects (GitHub serves assets from `objects.githubusercontent.com`); the loopback API client never does. Unpacking rejects absolute entries, `..` and drive prefixes and skips symlinks, so it cannot escape its directory. The provider talks only to a resolved loopback endpoint (`127.0.0.1:11434` for an external server, else the app's private port), and the managed service binds `127.0.0.1` with `OLLAMA_NO_CLOUD=1`, so it accepts no network peers and reports to no cloud. It has no API key and no keychain account. Setup and request errors carry a fixed sentence, never a URL, response body, or prompt text, and neither setup download carries paper text.
- **Data flow statement.** Settings and the first brief show: "Papers stay on this machine. To generate a brief, the text of the selected sections (~N tokens) is sent to <provider>." With Mock or Local (Ollama) the statement instead says the model runs on this machine and nothing is sent. A per-paper indicator records provider, model, and token count for the last call.
- **PDF handling.** Validate magic bytes, cap size, resolve all paths under the app data dir, reject traversal and symlink escapes, never execute PDF JavaScript (`isEvalSupported: false`), never open embedded attachments.
- **URL import.** Only `https://` URLs without credentials are fetched, and only when every address the host resolves to is public: loopback, RFC 1918 private, link-local, carrier-grade NAT, unique-local, unspecified, multicast and IPv4-mapped addresses are refused before a request is made. The check is re-applied to a page's `citation_pdf_url` and to every redirect hop, which the Rust fetcher follows by hand (five hops, 15 s, 25 MB PDF / 5 MB HTML caps) with the connection pinned to the checked addresses so a second DNS answer cannot rebind it (`src-tauri/src/metadata/url.rs`).
- **Untrusted LLM output.** Zod validation, quote length cap, rendered as text/Markdown by the app's own `src/lib/markdown.ts` (raw HTML is escaped; no Markdown or HTML-rendering dependency is in the tree), URLs in output are not auto-linked.
- **Logs.** A local log under `<app data dir>/logs/` (`src-tauri/src/logging.rs`) records ids, hashes, counts, lengths, durations, schema versions and error codes only: never paper text, titles, prompts, quotes, notes, file names, or keys. Redaction is a second line of defence: absolute Unix, Windows drive and UNC paths become `<path>`, URL query strings and fragments become `?<redacted>`, and `sk-`-shaped tokens become `<redacted>`; control characters are dropped so an event stays on one line, and a message is capped at 512 bytes. Command errors log their code and a fixed sentence, not the message, because the message can name a file. The panic hook logs the source file, line and column only, never the payload, and still chains to the default hook. One file per UTC day, seven retained, a day's file accepting nothing past 1 MiB; every I/O failure is a silent no-op. The `logs/` folder is excluded from backups and from the library, and no log is uploaded: no telemetry, no analytics, no crash upload.
- **Local DB.** Not encrypted at rest; it lives in the user profile and inherits OS file permissions. Documented in settings; backup archives are unencrypted by default with a warning.
- **Updater (planned).** Signed updates only, public key pinned in the Tauri config; signature verification failure blocks install. `tauri-plugin-updater` is not yet a dependency or registered in the shell.

## 15. Interfaces meant to change

- `PdfExtractor` (`src/services/pdf/extractor.ts`): `id`, `version`, `extract(bytes, opts): Promise<ExtractionResult>`. It exists: `createPdfJsExtractor()` is the pdf.js implementation at `pdfjs-dist@6.v1`, and `loadExtraction` takes its `version` for the cache key. A future `DoclingExtractor` is spawned by Rust; renderer calls it through a command with the same result shape. The OCR stage is not another extractor: it merges into the pdf.js result and composes the version `pdfjs-dist@6.v1+ocr:tesseract/v1`, so recognised text never reuses a pdf.js cache entry.
- `LlmProvider`: adding a provider touches one file, the registry, the settings schema and EVALS, plus a keychain account only when the provider is keyed; Local (Ollama) is keyless and runs in the Rust shell.
- `renderX(items: CslItem[])`: exporters are pure and registered, so a new citation style or RIS is additive.
- `AnchorResolver`: a pure function over `DocIndex`; swapping fuzzy scoring does not affect storage as long as `AnchorMatch` is stable.
