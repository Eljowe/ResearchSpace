# TASKS

Agent-sized tasks, 0.5-2 days each, grouped by milestone. Every task has one deliverable, the files it may touch, and a testable acceptance check. Do not start a task whose dependencies are not done. If an acceptance check cannot be run as written, stop and report rather than inventing a weaker check.

Conventions: read `AGENTS.md` first. One task per branch/commit, with the task id in the commit footer. "Done" means the acceptance check plus lint, typecheck, tests, and (if Rust changed) cargo test/clippy pass. Update the relevant doc when behaviour changes.

## M0: Skeleton and walking skeleton (4 days)

| ID | Title | Files touched | Acceptance check | Depends on |
|---|---|---|---|---|
| M0-01 | Scaffold Tauri + React + TS + tooling | `package.json`, `vite.config.ts`, `tsconfig.json`, `eslint.config.js`, `index.html`, `src/main.tsx`, `src/app/App.tsx`, `src-tauri/{Cargo.toml,tauri.conf.json,src/main.rs}` | `npm run tauri dev` opens a window showing "researchSpace"; `npm run build`, `npm run lint`, `npm run typecheck` pass; `npm test` runs one smoke test | - |
| M0-02 | SQLite connection and migration runner | `src-tauri/src/db/{mod,connection,migrate}.rs`, `src-tauri/migrations/0001_init.sql` (Rust-side tests, temp-dir DB; no TS harness) | Fresh temp DB gets every table in DATA-MODEL section 2, `schema_migrations` row 1, `user_version=1`; second open is a no-op; `PRAGMA foreign_keys` is ON; migration failure rolls back | M0-01 |
| M0-03 | App data dir and atomic file store | `src-tauri/src/store/{mod,paths,atomic}.rs`, `src-tauri/src/commands/store.rs`, `src/services/store.ts` | Write/read/delete round-trip; `../` and absolute ids rejected; simulated interruption leaves no partial target file and removes temp | M0-02 |
| M0-04 | Typed IPC wrapper and error contract | `src/services/ipc.ts`, `src/services/contracts.ts`, `src-tauri/src/commands/mod.rs`, `src-tauri/src/error.rs` | Unknown command yields `E_NOT_FOUND`, no panic; malformed response fails zod parse with a typed error; one integration test covers both | M0-01 |
| M0-05 | Import one PDF: hash, copy, rows | `src-tauri/src/commands/import.rs`, `src-tauri/src/ingest/hash.rs`, `src/services/import.ts`, `src/features/library/ImportButton.tsx` | Importing a fixture creates `sources` + `source_files`, file at `sources/<id>/original.pdf` with matching SHA-256; re-import returns duplicate with the existing id | M0-03, M0-04 |
| M0-06 | pdf.js extraction to text.json/layout.json | `src/workers/pdf.worker.ts`, `src/services/pdf/{extract,schema}.ts`, `tests/integration/extract.test.ts` | 3-page fixture yields 3 pages, monotonic char ranges, each item bbox inside page bounds in points; both JSON files persisted and re-readable | M0-05 |
| M0-07 | normalize() with segment map | `src/lib/text/normalize.ts`, `tests/unit/normalize.test.ts` | Table-driven cases for all 8 rules, including ligature and NFKC expansion; `origRangeFor` always covers the original range; empty/unicode input does not throw | M0-01 |
| M0-08 | Section detection v1 | `src/lib/text/sections.ts`, `tests/unit/text/sections.test.ts`, `tests/fixtures/sections/` | Fixtures detect Abstract, numbered Intro/Method/Results/Conclusion, References; ranges ordered and non-overlapping; unknown layout falls back to one section per page | M0-06, M0-07 |

## M0.5: Anchor spike, gate (3 days)

Runs on the fixture set in `tests/fixtures/manifest.json` (13 papers; see M0.5-03). No feature work starts until M0.5-05 is reviewed.

| ID | Title | Files touched | Acceptance check | Depends on |
|---|---|---|---|---|
| M0.5-01 | Exact and fuzzy quote resolver | `src/lib/anchor/{types,docIndex,resolve,levenshtein}.ts`, `tests/unit/resolve.test.ts` | Golden quotes resolve to expected original ranges; similarity 0.90 accepted, 0.89 rejected; page hint changes rank but never acceptance; 500 quote benchmark p95 < 150 ms | M0-07 |
| M0.5-02 | Range-to-rect mapping and reader overlay | `src/lib/anchor/rects.ts`, `src/features/reader/AnchorOverlay.tsx`, `tests/unit/rects.test.ts` | One rect per line, multi-line spans produce multiple rects; overlay on E01/E02/E05 lands within 2 pt of the selected text (manual check recorded) | M0.5-01, M0-06 |
| M0.5-03 | Fixture fetch and anchor eval harness | `scripts/fetch-fixtures.ts`, `tests/evals/resolve.eval.ts`, `tests/fixtures/manifest.json`, `tests/fixtures/labels/*.json` | Manifest covers 13 papers over 5 producers (E01-E10 gate, E11-E13 `extra`), PDFs gitignored and fetched with `npm run fixtures:fetch`; `npm run eval:anchors` prints match rate, range precision, false positives, p50/p95; match >= 95%, precision >= 99%, false positives 0; two runs differ by <= 1 pp | M0.5-01 |
| M0.5-04 | Re-anchoring and orphan handling | `src/lib/anchor/reanchor.ts`, `tests/evals/reanchor.eval.ts` | Simulated header/blank-page shift: >= 99% re-found, remainder stored as `orphan` rows with `orphaned_at`, zero claims dropped | M0.5-02, M0.5-03 |
| M0.5-05 | Spike report and go/no-go | `docs/SPIKE.md` | One command reproduces every metric; table of thresholds vs measured; known failure cases listed; explicit go/no-go recommendation reviewed by the user | M0.5-03, M0.5-04 |

## M1: Library and import breadth (10 days)

| ID | Title | Files touched | Acceptance check | Depends on |
|---|---|---|---|---|
| M1-01 | Crossref and arXiv metadata lookup | `src-tauri/src/metadata/{mod,crossref,arxiv}.rs`, `tests/fixtures/http/` | DOI returns CSL with title/authors/year/container/DOI; arXiv id returns preprint CSL; 429 retried with backoff; tests use recorded fixtures only | M0-05 |
| M1-02 | Metadata edit and derived columns | `src/features/library/MetadataForm.tsx`, `src/lib/csl/{schema,derive}.ts`, `src-tauri/src/db/sources.rs` | Editing title/author/year writes CSL and derived columns in one transaction; invalid date rejected; `metadata_incomplete` clears when required fields exist | M1-01 |
| M1-03 | Duplicate detection and merge | `src/features/library/DuplicateDialog.tsx`, `src-tauri/src/commands/merge.rs` | Same hash offers open/merge; same DOI with different hash links as second file; merge remaps annotations, anchors, and board nodes without orphans | M1-02 |
| M1-04 | Tags | `src/features/library/TagEditor.tsx`, `src/lib/tags.ts`, `src-tauri/src/db/tags.rs` | Add/remove persists JSON; filter uses `json_each`; case-insensitive dedupe; 50-tag limit enforced with a clear message | M1-02 |
| M1-05 | Collections | `src-tauri/src/db/collections.rs`, `src/features/library/Collections.tsx` | Create, nest, rename, delete; name unique per parent, case-insensitive; deleting a collection keeps papers; counts match `collection_items` | M0-02 |
| M1-06 | Library list, inspector, reading status | `src/features/library/{LibraryPage,PaperRow,Inspector}.tsx`, `src/lib/readingStatus.ts`, `tests/e2e/library.spec.ts` | Seeded 2,000-row library scrolls without dropped frames; sort/filter combinations correct; status updates persist; `j`/`k`/`Enter` work | M1-02, M1-05 |
| M1-07 | FTS search for papers and notes | `src-tauri/src/db/search.rs`, `src/features/search/*`, `tests/integration/search.test.ts` | Title/author/abstract/body matches ranked by bm25; snippet marks the term; < 200 ms on seeded 2,000 papers; empty and exotic queries do not error | M1-06 |
| M1-08 | Multi-file import queue and states | `src/features/library/ImportDialog.tsx`, `src/services/importQueue.ts` | 10 mixed files queue with per-item progress; failures retryable; cancel mid-extraction leaves no source row; duplicates offer open | M1-03 |
| M1-09 | URL import for direct PDFs and landing pages | `src-tauri/src/metadata/url.rs`, shared import flow | Direct PDF URL validates content type and imports; HTML landing page extracts DOI/citation meta; non-PDF rejected with `E_PDF_CORRUPT`; redirect and size caps enforced | M1-01, M1-08 |
| M1-10 | Library empty/error states and a11y pass | `src/features/library/*`, `tests/e2e/library-a11y.spec.ts` | Empty/loading/error reachable via fixtures; axe reports no serious violations; keyboard-only import, filter, and open | M1-06 |

## M2: Reader and grounded briefs (12 days)

| ID | Title | Files touched | Acceptance check | Depends on |
|---|---|---|---|---|
| M2-01 | Virtualised PDF viewer with text layer | `src/features/reader/{PdfViewer,PageCanvas}.tsx`, `src/services/pdf/render.ts` | 300-page fixture scrolls at ~60 fps; only visible page +/- 1 canvases mounted; selection on page 3 returns the expected text | M0.5-02 |
| M2-02 | Reader shell, three panes, section rail | `src/features/reader/{ReaderPage,SectionRail,ResizeHandle}.tsx`, `src/styles/` | Pane widths resize and persist; section click scrolls to section start; rail collapses below 1100 px; deep link `/reader/:id?page=4` opens correctly | M2-01, M0-08 |
| M2-03 | Zoom, fit, scroll memory, reading status | `src/features/reader/PdfToolbar.tsx`, `src/lib/readerViewport.ts` | Fit width/page and 50-400% zoom clamp; reopening restores page and zoom; auto skimming/read rules match UX section 14 and never downgrade | M2-02, M1-06 |
| M2-04 | Provider interface, mock provider, keychain, settings | `src/services/llm/{provider,registry,mock}.ts`, `src-tauri/src/secrets.rs`, `src/features/settings/Providers.tsx` | Mock returns a valid brief; key save/read/delete through keychain; key never returned to the UI after save; provider switch needs no restart | M0-04 |
| M2-05 | Anthropic provider | `src/services/llm/anthropic.ts`, `tests/fixtures/llm/anthropic/` | Streaming deltas render in order; usage mapped to cost; 401 -> `E_LLM_AUTH`; 429 retried; recorded-response test passes | M2-04 |
| M2-06 | OpenAI and Google providers | `src/services/llm/{openai,google}.ts` | Same contract suite passes for both; model list and prices match settings; malformed output reaches `E_LLM_SCHEMA` path | M2-04 |
| M2-07 | Brief prompt v1, schema, validation retry | `prompts/brief.v1.md`, `src/services/llm/prompts.ts`, `src/lib/brief/{schema,validate}.ts` | Rejects quotes > 25 words and unknown `sectionId`; retry includes the zod error; second failure yields `E_LLM_SCHEMA`; tokens counted for both attempts | M2-05 |
| M2-08 | Brief job, cache, persistence | `src-tauri/src/jobs/handlers/brief.rs`, `src/services/brief/generate.ts`, `src-tauri/src/db/briefs.rs` | Cache hit for same `(contentHash, promptVersion, model)`; new model creates a new row; `brief.json` parses; cancel mid-stream leaves no `ready` row | M2-07, M0-03 |
| M2-09 | Anchor integration and coverage | `src/services/brief/anchor.ts`, `src/lib/brief/coverage.ts`, `src-tauri/src/db/anchors.rs` | Every claim quote produces an anchor row; coverage equals resolved/total from the DB; multi-quote claims need all quotes; rerun is idempotent | M2-08, M0.5-01 |
| M2-10 | Hover peek and click-to-jump | `src/features/reader/{ClaimRow,QuotePeek,JumpController}.tsx` | Hover appears after 150 ms and closes on Esc; click fits width, scrolls, pulses; Esc restores scroll and focus; reduced motion path has no pulse; live region announces page | M2-09 |
| M2-11 | Coverage badge and per-section regeneration | `src/features/reader/{CoverageBadge,CoveragePanel}.tsx`, `src/services/brief/regenerate.ts` | Coverage < 80% shows amber warning with count; regenerating one section replaces only its claims and anchors; cost delta displayed | M2-09 |
| M2-12 | Brief empty/loading/streaming/failed states | `src/features/reader/BriefPane.tsx`, `tests/e2e/reader-brief.spec.ts` | All five states reachable with the mock provider; failure exposes code, retry, model switch; arrival shifts layout by <= 8 px | M2-04, M2-08 |
| M2-13 | Local model provider (Ollama) | `src-tauri/src/local_llm/`, `src-tauri/src/commands/local_llm.rs`, `src/services/llm/ollama.ts`, `src/features/settings/Providers.tsx` | Settings enables Local (Ollama) with no key; a pulled 4B model generates a schema-valid brief; not-running and model-missing are actionable; the client reaches a loopback-only resolved endpoint (external 11434 or the managed private port) with redirects disabled; unit tests use injected transports and no network | M2-06 |
| M2-14 | Brief cost estimate beside tokens | `src/lib/brief/pricing.ts`, `src/features/reader/{BriefPane,briefPaneModel,briefAckModel}.tsx`, `src/features/settings/Providers.tsx` | A stored brief shows tokens, attempts and an estimated cost; listed hosted models use the as-of price table, Mock/Ollama show free (local), OpenCode Go shows included in subscription, unlisted models show price not listed; the Settings model field shows the same basis | M2-09 |
| M2-15 | On-demand local runtime and setup wizard | `src-tauri/src/local_runtime/`, `src-tauri/src/commands/local_runtime.rs`, `src/features/settings/LocalModelCard.tsx` | One setup action downloads this platform's pinned runtime archive (Windows `ollama-windows-amd64.zip` or `ollama-windows-arm64.zip`, the universal macOS `ollama-darwin.tgz`, or Linux `ollama-linux-amd64.tar.zst` or `ollama-linux-arm64.tar.zst`, each with its exact byte count and SHA-256 pinned and verified before unpacking), unpacks it under local app data, starts a private loopback server, and pulls the selected model with visible progress and cancel; an already-running Ollama on 11434 is preferred; failures are actionable and no prompt text is logged; the installer stays small | M2-13 |
| M2-16 | One-click local fallback | `src/features/reader/BriefPane.tsx`, `src/features/reader/ReaderPage.tsx`, `src/features/reader/briefPaneModel.ts` | A missing or rejected hosted key offers "Use local model instead"; it saves Local (Ollama), generates when the local service has the model, and opens Settings when setup is incomplete; no other error code offers it and nothing switches automatically | M2-13 |
| M2-17 | Local per-section brief runner and citations | `prompts/brief.local.v1.md`, `src/lib/brief/citations.ts`, `src/services/brief/local.ts`, `src/services/llm/{brief,prompts,provider}.ts` | Local briefs use numbered-sentence cites, generate one section at a time, merge with scoped claim ids and a final tldr, skip a failed section, store brief-local@1 in the cache key, and keep the hosted brief@3 path unchanged | M2-13 |

## M3: Notes and citations (8 days)

| ID | Title | Files touched | Acceptance check | Depends on |
|---|---|---|---|---|
| M3-01 | Annotation create/edit/delete | `src/features/reader/{SelectionToolbar,AnnotationLayer}.tsx`, `src/lib/anchor/fromSelection.ts`, `src-tauri/src/db/annotations.rs` | Four highlight colours persist with anchor + rects; note composer saves Markdown; delete shows 5 s undo; reload restores overlays | M2-10 |
| M3-02 | Annotation rail and inspector | `src/features/reader/{SectionRail,AnnotationInspector}.tsx` | Annotations listed by page and colour; click jumps; filter works; keyboard reachable; orphaned annotation flagged | M3-01 |
| M3-03 | Notes editor with autosave | `src/features/notes/{NotesPage,NoteEditor}.tsx`, `src-tauri/src/db/notes.rs`, `src/lib/markdown.ts` | Markdown preview, 800 ms autosave, title from H1, draft recovered after forced reload, no raw HTML rendered | M0-04 |
| M3-04 | Citation picker | `src/features/notes/CitationPicker.tsx` | Search by title/author; insert `[@key]` with optional locator; duplicate insert prevented; unknown key flagged before export | M3-03, M1-01 |
| M3-05 | Note references and passage anchors | `src/services/notes/refs.ts`, `src/lib/anchor/noteRef.ts`, `src-tauri/src/db/note_refs.rs` | Passage citation creates `note_refs` + anchor; clicking opens the PDF at the rects; quote stored; deleting the ref orphans or removes the anchor explicitly | M3-04, M2-09 |
| M3-06 | Notes list, search, backlinks | `src/features/notes/NotesList.tsx`, `src-tauri/src/db/backlinks.rs` | List sorted by updated; FTS search returns snippet; backlinks count papers and passages; empty state present | M3-03, M1-07 |
| M3-07 | Note export: Markdown + bib | `src/lib/export/note.ts`, `src/services/export.ts` | `.md` has citation markers and generated references; `.bib` is cited-only; keys match; page locators stay as blockquote attributions | M3-05 |
| M3-08 | Backlinks from library and reader | `src/features/library/Inspector.tsx`, `src/features/reader/SectionRail.tsx` | Paper inspector lists referencing notes with counts matching `note_refs`; click opens the note | M3-06 |

## M4: Board (5 days)

| ID | Title | Files touched | Acceptance check | Depends on |
|---|---|---|---|---|
| M4-01 | Board canvas and persistence | `src/features/board/{BoardPage,BoardCanvas}.tsx`, `src-tauri/src/db/board.rs` | Pan/zoom/drag 200 nodes at >= 50 fps; positions written after 250 ms debounce; reload restores exact layout | M1-06 |
| M4-02 | Add paper, note, text, group nodes | `src/features/board/AddNode.tsx` | Adds at viewport centre; duplicate paper/note node prevented with focus on existing; deletion of a paper leaves a placeholder until removed | M4-01, M3-03 |
| M4-03 | Edges and relations | `src/features/board/EdgeMenu.tsx` | Five relation kinds; inline label edit; self-edge blocked; deleting a node removes its edges | M4-01 |
| M4-04 | Groups | `src/features/board/GroupNode.tsx` | Resize, drag moves children, collapse hides children, z-order stable across reload | M4-01 |
| M4-05 | Board keyboard and a11y | `src/features/board/*` | Tab reaches nodes in visual order; Enter opens; arrows nudge 8 px; labels include kind and title; reduced motion disables transitions | M4-02 |
| M4-06 | Open reader from node and return | `src/features/board/useOpenNode.ts` | Double-click opens reader; back returns to board with prior viewport; pending drag is flushed before navigation | M4-01, M2-02 |

## M5: References and export (6 days)

| ID | Title | Files touched | Acceptance check | Depends on |
|---|---|---|---|---|
| M5-01 | CSL canonical store and column sync | `src/lib/csl/{normalize,derive}.ts`, `src-tauri/src/db/sources.rs` | One write path updates CSL and derived columns; 50-fixture test asserts they agree; invalid CSL rejected before write | M1-02 |
| M5-02 | Cite keys and collision policy | `src/lib/csl/citeKey.ts` | Three `smith2020` papers get `smith2020`, `smith2020a`, `smith2020b`; rename updates `note_refs` and note bodies after confirmation; unknown-key scan reports misses | M5-01 |
| M5-03 | citation-js styles | `src/lib/export/{csl,bibliography}.ts`, `tests/unit/export.test.ts` | 6-item fixture renders in APA, Chicago author-date, Chicago notes, IEEE, Vancouver; snapshots reviewed; sorting per style; missing author does not throw | M5-02 |
| M5-04 | BibTeX and RIS exporters | `src/lib/export/{bibtex,ris}.ts` | Round-trip fixture preserves authors, title case, year, DOI, pages; keys equal `cite_key`; SP/EP split; UTF-8 preserved | M5-03 |
| M5-05 | Export dialog and scopes | `src/features/export/ExportDialog.tsx` | Counts correct for whole library, collection, selection, cited-only; files written atomically; cancel leaves no file; report shown | M5-04, M3-07 |
| M5-06 | Missing metadata handling | `src/lib/export/missing.ts`, `src/features/export/Warnings.tsx` | Missing year renders `n.d.`; missing author warns; export requires confirmation; `export-report.txt` written | M5-05 |
| M5-07 | Notes to Pandoc path | `src/lib/export/note.ts`, `docs/EXPORT.md` | Exported `.md` + `.bib` produces a DOCX via `pandoc --citeproc` in a smoke script; citations resolve; locators preserved | M5-05 |

## M6: Hardening and beta (10 days)

| ID | Title | Files touched | Acceptance check | Depends on |
|---|---|---|---|---|
| M6-01 | Scanned and low-text PDF detection | `src/services/pdf/diagnostics.ts`, `src-tauri/src/ingest/diagnostics.rs` | Scanned fixture flagged `E_PDF_NO_TEXT` with guidance; normal text PDF not flagged; threshold documented and unit-tested | M0-06 |
| M6-02 | Large-file performance | `src/workers/pdf.worker.ts`, `src/features/reader/PdfViewer.tsx` | 200 MB / 1,000-page fixture imports in < 90 s on the reference machine; UI remains responsive; memory < 800 MB; hard size/page limits enforced with messages | M2-01 |
| M6-03 | Backup and restore | `src-tauri/src/backup.rs`, `src/features/settings/Storage.tsx` | Zip of DB + sources restores 300 papers with anchors and notes into an empty data dir; corrupt archive rejected without touching existing data | M0-02 |
| M6-04 | Updater and Windows code signing | `src-tauri/tauri.conf.json`, `.github/workflows/release.yml` | Signed MSI installs on a clean VM; update from N-1 verifies signature; tampered update rejected; no signing secrets in the repo | M0-01 |
| M6-05 | Error-state audit | `src/features/*`, `docs/UX.md` | Every row in UX section 16 reachable via injected failure; each offers an action; no raw stack traces or keys in the UI | M2-12, M1-10 |
| M6-06 | Privacy notice and per-paper provider indicator | `src/features/settings/Privacy.tsx`, `src/features/reader/BriefPane.tsx` | First brief requires acknowledgement; indicator shows provider, model, tokens; proxy log confirms no calls outside the CSP allowlist | M2-05 |
| M6-07 | Diagnostics bundle | `src-tauri/src/diagnostics.rs` | Bundle contains versions, schema version, log tail, job errors; automated scan finds no paper text, quotes, notes, or keys | M6-05 |
| M6-08 | Accessibility audit | `src/features/*`, `tests/e2e/a11y.spec.ts` | axe zero serious on Library, Reader, Notes, Settings; keyboard-only flow import -> brief -> jump -> note; screen-reader pass recorded | M6-05 |
| M6-09 | Beta checklist and regression run | `docs/BETA.md`, `tests/evals/runs/` | Tier 1 + 2 evals meet thresholds; clean-VM install, restore, and 10-paper scripted run pass; known issues listed with owners | M6-04, M6-08 |
| M6-10 | Splash window and startup readiness | `src-tauri/tauri.conf.json`, `src-tauri/src/lib.rs`, `src/features/splash/SplashPage.tsx`, `src/services/appReady.ts`, `docs/UX.md` | Splash visible within 500 ms of process start (release build), shows app name, version and a status line (opening database -> migrations -> ready); closes on the frontend `app:ready` event with the main window visible without a white flash; startup failure shows the error code on the splash and exits cleanly; focus lands on the main window after handover; hard 10 s cap falls back to the main window; works under `npm run tauri dev` | M0-01 |
| M6-11 | macOS and Linux installers | `.github/workflows/release.yml`, `docs/DISTRIBUTION.md`, `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` | A `v*` tag push produces unsigned `.dmg` (universal), `.deb`, and `.AppImage` artifacts alongside the existing Windows MSI/NSIS; each artifact installs and launches on its own OS; an API key saves and reads through the macOS Keychain; Linux shows a clear message when no keyring daemon is present | M6-04 |

Note: Tauri 2 two-window pattern - a frameless always-on-top splash window shown at setup, the main window hidden until the frontend emits `app:ready` after the DB check.

## M7: Projects (v2)

| ID | Title | Files touched | Acceptance check | Depends on |
|---|---|---|---|---|
| M7-01 | Projects schema and CRUD commands | `src-tauri/migrations/NNNN_projects.sql`, `src-tauri/src/db/projects.rs`, `src-tauri/src/commands/projects.rs`, `src/db/projects.ts` | Migration applies to a v1 fixture DB and rolls back on simulated failure; create/rename/archive/list round-trip over IPC; `Thesis` rejected when `thesis` exists, on create and on rename; archived project leaves the list but its row and memberships survive a reopen; deleting a source removes its membership rows | M0-02 |
| M7-02 | Project filter for library list and search | `src-tauri/src/db/sources_list.rs`, `src-tauri/src/db/search.rs`, `src-tauri/src/commands/{sources,search}.rs` | `sources_list` and `search_all` take an optional project id matched through `project_sources`; it composes with status, tag and collection in any combination and returns the same rows as applying the filters separately; unset id returns everything, unknown id returns empty without an error; 2,000-paper fixture stays < 200 ms per call | M7-01, M1-06, M1-07 |
| M7-03 | Project scoping for notes, collections and board | `src-tauri/src/db/{notes,collections,board}.rs`, `src/db/types.ts` | Notes, collections and board-node list queries accept an optional project id; rows with NULL `project_id` appear under every project; set and clear round-trip; a v1 DB upgrades with all existing rows NULL | M7-01 |
| M7-04 | Project switcher UI | `src/features/library/ProjectSelect.tsx`, `src/app/ProjectChip.tsx`, `src/features/library/LibraryPage.tsx`, `tests/e2e/projects.spec.ts` | Rail select and top-bar chip show the same active project; switching re-scopes library, notes, board and search without a reload; "All projects" is the default; the active id persists across restart through settings; Tab reaches both controls, arrows move in the menu, `Esc` returns focus; the empty state matches UX 3.1 | M7-02, M7-03 |
| M7-05 | Add to project affordances | `src/features/library/{Inspector,ImportDialog}.tsx`, `src/features/library/api.ts` | Inspector action and library row action add a paper to a project without removing it from others; the import dialog defaults to the active project and imports into it; adding twice is a no-op reported as "Already in project", never a duplicate membership | M7-04 |
| M7-06 | Project isolation e2e | `tests/e2e/projects.spec.ts` | Create "Thesis", import two papers into it, create "Grant" and switch: library lists neither paper, board is empty, search for their titles returns no hits; switching back restores both; "All projects" shows both papers | M7-05 |

## Status

No task in this list is complete until its acceptance check is recorded in a commit or PR. Start at M0-01 in dependency order. M0.5-05 is a user review gate; do not begin M1 before the go/no-go is recorded. M7 (projects) is designed, not started: it is a v2 milestone and waits until M6 is closed.
