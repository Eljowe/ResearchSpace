# researchSpace

A Windows-first desktop tool for reading and managing academic papers. Import a PDF, DOI, or arXiv URL; read the paper beside an LLM brief whose every claim carries a verbatim quote from the source; each claim shows its quote inline, and clicking the quote jumps to that sentence in the PDF; highlight and annotate; write notes that cite exact passages; arrange papers on a spatial board; export references in APA, Chicago, IEEE, Vancouver, BibTeX, or RIS.

> **Thesis.** A research tool is only trustworthy if every generated statement can be traced, in one click, to the words on the page. Grounding is the product, not a feature.

## Status

Implemented, November 2026. The desktop app builds and runs: import by PDF, DOI, or arXiv/URL with Crossref/arXiv metadata; a library with tags, duplicates and metadata editing; projects (migration `0002_projects.sql`, `src-tauri/src/commands/projects.rs`, `src/features/projects`) that scope the library, search, notes, board and reader; the three-pane reader with grounded briefs whose quotes are shown inline; highlights and notes with citations; the spatial board; FTS5 search; the OCR fallback for scanned pages (M8); and APA, Chicago, IEEE, Vancouver, BibTeX and RIS export. The M0.5 anchoring spike passed and is still the gate for the anchor layer; the remaining hardening tasks and their acceptance checks are in `TASKS.md`.

## What v1 does

- Import by PDF file, DOI, or arXiv/URL; metadata via Crossref/arXiv; edit by hand; dedupe by SHA-256 and DOI.
- Read in a three-pane reader: section rail, grounded brief, virtualised PDF.
- Generate a per-paper brief: TL;DR, section summaries, typed claims, terms, open questions. Every claim resolves to a quote with page and rectangles.
- Show grounding coverage per paper; below 80% warn and offer per-section regeneration.
- Highlight, underline, annotate; jump between annotations and source.
- Write Markdown notes with `[@key]` citations and passage-level references; export notes plus `.bib`.
- Organise papers and notes on a spatial board (React Flow).
- Search everything offline with SQLite FTS5.
- Export cited-only or whole-library bibliographies in APA, Chicago, IEEE, or Vancouver, plus BibTeX/RIS.

## Installers

Release builds are Windows MSI and NSIS, a universal macOS `.app` in a `.dmg`, and Linux `.deb` and AppImage bundles; one configuration produces all three, built per-platform by `.github/workflows/release.yml` on a `v*` tag. They are unsigned today, and macOS/Linux are preview artifacts until they have been tested on their own OS. Build commands, prerequisites, signing status, and platform limits are in `docs/DISTRIBUTION.md`.

## Documents

| File | Contents |
|---|---|
| `docs/PLAN.md` | Vision, target user, core loop, scope, non-goals, milestones, why this order |
| `docs/ARCHITECTURE.md` | Processes, layers, ingest pipeline, anchor algorithm, job queue, caching, errors, disk layout, performance, security |
| `docs/DATA-MODEL.md` | Full SQLite DDL, relationships, FTS5, migration policy, CSL-JSON rationale |
| `docs/UX.md` | Screens, wireframes, reader interaction, keyboard map, states, tokens, accessibility |
| `docs/EXPORT.md` | CSL-JSON pivot, field mappings, citation-js usage, note export, key collisions |
| `docs/EVALS.md` | 13-paper fixture set (5 producers), labelling, metrics, prompt regression workflow |
| `docs/DISTRIBUTION.md` | Platform installers, local build commands, signing status, feature parity |
| `docs/DECISIONS.md` | ADR-001 to ADR-010 |
| `TASKS.md` | Agent-sized tasks M0-M6 with acceptance checks and dependencies |
| `AGENTS.md` | Conventions every agent must follow before writing code |

## How the repo will be built

Each task in `TASKS.md` is 0.5-2 days, names the files it touches, and has a testable acceptance check. Agents implement one task per branch/commit; reviewers run the acceptance check plus `npm run lint`, `npm run typecheck`, `npm test`, and Rust tests when `src-tauri` changed. Milestones run in order: M0 skeleton, M0.5 anchor spike (gate), M1 library and import, M2 reader and briefs, M3 notes and citations, M4 board, M5 references and export, M6 hardening and beta.

## Principles

1. The LLM never emits offsets or page numbers as truth; quotes are the only grounding input.
2. Local files and SQLite are the source of truth. The app works offline except for metadata lookup and LLM calls.
3. Papers never leave the machine. Only prompt text (paper text for the selected sections) goes to the chosen LLM provider; the UI says so per paper.
4. Every failure is visible. Orphaned anchors and incomplete metadata are shown, never silently dropped. No telemetry, no accounts, no server.

## Non-goals for v1

Collaboration and sharing, mobile, cloud sync, OCR-first handling of scanned PDFs, literature-graph discovery, writing assistance, reference-manager replacement, browser extension.
