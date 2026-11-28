# PLAN

## 1. Vision

researchSpace is a local-first reading desk for academic papers. It replaces the split between a PDF viewer, a notes app, and a reference manager with one surface where reading, claims, quotes, notes, and citations stay connected.

The differentiator is not summarisation. Summaries are cheap and untrustworthy. The differentiator is that every generated sentence points at the exact sentence in the PDF that supports it, and the user can check that in one click. A brief with 90% grounded claims and visible coverage is useful; a fluent brief with invisible provenance is a liability.

## 2. Target user

A PhD student or researcher maintaining an active library of roughly 30-300 papers, working on one machine (Windows), reading in batches for a literature review, a grant, or a thesis chapter. They already have PDFs in folders and DOIs in a spreadsheet. They do not want an account, a sync service, or a subscription. They may use Zotero for storage but want a reading and synthesis surface that Zotero does not provide.

Success signal: after two weeks, the user opens researchSpace before opening the PDF folder, and exports a cited-only bibliography from notes without retyping references.

## 3. Core loop

1. Import: drop PDFs, paste DOIs, paste arXiv links. Metadata resolves; duplicates are caught.
2. Triage: library list with reading status, tags, search.
3. Read: open a paper in the three-pane reader. Generate a brief if absent.
4. Verify: hover a claim to see its quote; click to jump to the sentence; leave a highlight or note.
5. Synthesise: write a note that cites papers and specific passages; citations carry the quote.
6. Organise: place papers and notes on the board, draw relations, group by theme.
7. Export: bibliography in APA/Chicago/IEEE/Vancouver/BibTeX/RIS, note as Markdown plus `.bib`.

## 4. What the first session must feel like

Target: first grounded claim within three minutes of first launch, no documentation read.

| Minute | Expected experience |
|---|---|
| 0:00 | Empty library with one primary action: "Import papers". Short line: "Your PDFs stay on this machine." |
| 0:30 | Drag five PDFs in. Each row appears immediately with filename; metadata fills in progressively; two lookups fail and show an inline "Add details" button, not a blocking modal. |
| 1:30 | Library shows titles, years, authors, reading status. One obvious "Open" action on the selected row. |
| 1:45 | Reader opens on page 1. Rail lists detected sections; brief pane shows "No brief yet" with one button and a model/cost estimate. |
| 2:00 | Click "Generate brief". Progress streams: extracting (cached), resolving sections, generating, grounding. The PDF remains usable. |
| 2:40 | Brief appears with a coverage badge ("91% grounded, 39/43 claims"). First claim is hoverable. |
| 2:50 | Hover shows the quote and page; click scrolls the PDF, zooms to fit width, highlights the sentence for a second. Escape returns to the claim. |

If any of those steps needs a settings detour, the first-session goal fails.

## 5. Scope for v1

In scope:

- Import PDF/DOI/arXiv/URL; Crossref and arXiv metadata; manual editing; dedupe by SHA-256 and DOI.
- Library: list, sort, filter, tags, reading status, FTS5 search.
- Reader: virtualised PDF, text layer, section rail, zoom/fit, scroll memory.
- Briefs: schema-validated LLM output, quote grounding, coverage, per-section regeneration, cost accounting.
- Annotations: highlight, underline, note; anchors to text.
- Notes: Markdown editor, citation picker, passage references, backlinks, export.
- Board: paper and note nodes, edges, groups, positions persisted.
- References: CSL-JSON canonical, APA/Chicago/IEEE/Vancouver plus BibTeX/RIS, cited-only export.
- Hardening: scanned-PDF detection with page-level OCR fallback for image-only pages (M8), large-file limits, backup/restore, updater and signing, error states, accessibility pass.
- Splash window for startup and migration feedback (M6).

## 6. Non-goals for v1

| Non-goal | Why now |
|---|---|
| Collaboration, sharing, comments from others | Requires server identity; contradicts local-first |
| Mobile or web app | Different PDF and file-system constraints |
| Cloud sync | Conflict resolution is a project of its own |
| OCR as the default ingest path for every PDF | Rasterise-and-recognise on every import taxes digital papers for nothing; page-level fallback for image-only pages ships in M8, where a WASM engine in the renderer is not a second runtime |
| Literature-graph discovery, citation-network exploration | Needs large indexes and a different data model |
| Writing assistant, drafting, paraphrasing | Out of the read-verify-synthesise loop |
| Reference-manager replacement (BibTeX library sync, browser connector) | Zotero exists; we import/export instead |
| Freehand ink, PDF editing | Not needed for the core loop |
| Python sidecar (Docling/GROBID) | Deferred behind the `ingest` interface; two runtimes are not a v1 cost |

## 7. Milestones

Durations assume one developer driving agents, 5 productive days per week. They are planning estimates, not commitments.

| ID | Milestone | Days | Acceptance criteria |
|---|---|---|---|
| M0 | Skeleton and walking skeleton | 4 | App launches on Windows; SQLite migrates; a PDF imports, hashes, copies to the data dir; pdf.js extraction writes `text.json`/`layout.json`; `normalize()` and section detection pass fixtures |
| M0.5 | Anchor spike (gate) | 3 | On 10 open-access papers: quote match rate >= 95%, range precision >= 99% (IoU >= 0.5 vs recorded labels), 0 silently dropped quotes, resolution p95 < 150 ms per claim; re-anchoring leaves 0 orphans unaccounted; `docs/SPIKE.md` reproduces the numbers with one command |
| M1 | Library and import breadth | 10 | 20 mixed imports (PDF, DOI, arXiv, URL) with correct metadata for >= 90%; duplicate PDF flagged; tags, reading status, FTS search (< 200 ms on 300 papers); all failure states reachable |
| M2 | Reader and grounded briefs | 12 | Brief generated on 10 papers; median coverage >= 80%; every resolved claim jumps to a visually correct location; per-section regeneration works; cost and tokens stored per paper; provider switch without restart |
| M3 | Notes and citations | 8 | Note citing 5 papers and 3 passages exports to Markdown + `.bib`; citation renders in APA; clicking a passage reference opens the PDF at the quote; note-paper backlinks work |
| M4 | Board | 5 | 200 nodes drag at >= 50 fps; positions and edges persist across restart; opening a paper from a node returns to the board at the prior viewport |
| M5 | References and export | 6 | Same 13-paper library (E01-E10 gate, E11-E13 extra) exports in APA, Chicago, IEEE, Vancouver, BibTeX, RIS; cited-only export excludes uncited sources; duplicate keys resolved; missing metadata warned |
| M6 | Hardening and beta | 10 | Signed installer on a clean Windows VM; backup/restore round-trips a 300-paper library; scanned PDF detected with guidance; 200 MB / 1000-page PDF usable; keyboard-only pass on Library, Reader, Notes; error-state audit closed; splash window shows within 500 ms and hands over without a flash |

Total: about 58 working days, roughly 12 weeks. M0.5 can overlap the last two days of M0 only if M0-06/M0-07 are done. v2 adds projects (M7); they are designed but not scheduled, see section 8.

## 8. Projects (v2 - designed)

v1 is one library. v2 adds projects as views over that same library, not as separate stores: papers, notes and board nodes stay in one database, and a project is the set of member papers plus the notes and board layouts scoped to it. A project switcher in the rail picks the active project, and the library list, notes, board and search then show only that project's content, with "All projects" as the default view that shows everything. A paper can belong to several projects, so a method paper can sit in both a thesis chapter and a grant without being imported twice. Briefs are unaffected: a brief hangs off a source and its content hash, not a project, so switching projects never regenerates or re-prices one.

Rejected alternative: isolated data directories, one database and `sources/` tree per project. It gives hard isolation for free, but it copies shared papers, makes cross-project search impossible, and turns "use this paper in both" into export/import. For academic work, where the same paper feeds a chapter, a talk and a grant, shared papers and cross-project search matter more than hard separation.

Dependencies: the schema additions in DATA-MODEL section 2 - `projects`, the `project_sources` join, and nullable `project_id` on `notes` and `board_nodes`, where NULL means visible in every project. Notes and board nodes are already their own tables, so scoping them is one column plus a filter; the library list and search need an `EXISTS` against `project_sources` and gain a `projectId` filter that composes with the existing status and tag filters.

## 9. Why this order

- **Anchoring first.** It is the riskiest assumption: that PDF text extraction plus fuzzy matching is reliable enough across publishers. Discovering this in week 8 would invalidate the brief UI. The spike runs on real papers before any feature depends on it.
- **Library before reader.** A reader with no library cannot be demonstrated; a library with no reader is already useful for triage and export. It also forces the import, metadata, and storage contracts early.
- **Briefs before notes.** Notes cite passages, which need anchors; anchors are proven in M0.5 and wired in M2. Doing notes first would duplicate anchor work.
- **Board late.** It is additive and low-risk; it consumes entities that already exist. Building it early would freeze node models before notes and references stabilise.
- **Export before hardening.** Export exposes metadata gaps (missing authors, years, pages), which then feed the hardening milestone instead of being discovered at beta.
- **Hardening last.** Signing, updater, backups, and performance work need a stable schema and a real installer to test against.

## 10. Team and tooling assumptions

- One developer plus AI agents; tasks sized for a single agent session with a reviewable diff.
- Windows 11 development machine with WebView2, Node 22, Rust stable, and Visual Studio Build Tools for the Tauri linker.
- No CI in the first month; local scripts are authoritative. A GitHub Actions workflow is added in M6 (lint, typecheck, unit, cargo test) before beta.
- LLM costs during development are capped by a monthly budget set in settings; the mock provider is the default in tests and browser mode.
- The fixture set is committed as metadata plus hashes; PDFs are fetched by script, never committed.

## 11. Main risks

| Risk | Mitigation |
|---|---|
| Quote resolution fails on two-column or footnote-heavy PDFs | M0.5 gate, 13-paper fixture spanning layouts (E01-E10 gate, E11-E13 extra), orphan UI, per-section regeneration |
| LLM produces paraphrases instead of quotes | Prompt rule, zod validation, quote length limit, rejection + single retry, hallucination spot check in EVALS |
| PDF text extraction quality varies by producer | Store char-to-item map, keep `layout.json`, allow re-extraction with a new extractor version behind `ingest` |
| Scope creep into reference management | CSL pivot plus import/export only; explicit non-goals |
| Agent-authored code drifts from conventions | AGENTS.md, task acceptance checks, small diffs, strict lint/typecheck |
| Windows code signing cost and setup | Started in M6, budgeted; unsigned dev builds until then |
