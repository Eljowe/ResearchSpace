# DECISIONS

Architecture Decision Records. Statuses: `accepted`, `deferred`, `superseded`. Dates are decision dates, not review dates. A new decision that changes one of these gets a new ADR and marks the old one `superseded`.

| ID | Decision | Status | Date |
|---|---|---|---|
| ADR-001 | Tauri v2 over Electron | accepted | 2026-11-18 |
| ADR-002 | Local-first SQLite over a server database | accepted | 2026-11-18 |
| ADR-003 | pdfjs-dist extraction over Python/Docling in v1 | accepted | 2026-11-18 |
| ADR-004 | Ground on verbatim quotes, never model-emitted offsets | accepted | 2026-11-18 |
| ADR-005 | CSL-JSON as the reference pivot | accepted | 2026-11-19 |
| ADR-006 | Pluggable LLM providers behind one interface | accepted | 2026-11-19 |
| ADR-007 | FTS5 first, local embeddings deferred | accepted | 2026-11-19 |
| ADR-008 | React Flow for the spatial board | accepted | 2026-11-20 |
| ADR-009 | No auth, no sync, no collaboration in v1 | accepted | 2026-11-20 |
| ADR-010 | One SQLite job queue with two consumers | accepted | 2026-11-21 |
| ADR-011 | Local model via Ollama, loopback from the Rust shell | superseded | 2026-11-22 |
| ADR-012 | On-demand portable Ollama runtime | superseded | 2026-11-22 |
| ADR-013 | Per-platform portable Ollama runtime | accepted | 2026-11-22 |
| ADR-014 | No job runner in v1 | accepted | 2026-11-24 |
| ADR-015 | No server-state library in v1 | accepted | 2026-11-24 |
| ADR-016 | `exactOptionalPropertyTypes` stays off | accepted | 2026-11-24 |

## ADR-001: Tauri v2 over Electron

**Context.** The app needs filesystem access, SQLite, keychain, a native window, and a small installer. Electron bundles Chromium and Node; Tauri uses the system WebView2 and a Rust core.

**Decision.** Tauri v2 with React in the renderer.

**Consequences.** Installer is roughly 5-10 MB plus the PDF/LLM code versus 100 MB+ for Electron; memory is lower on a 300-paper library. The cost is a Rust sidecar for files, DB, and jobs, and WebView2 variance across Windows versions. Rust is also the place where PDF extraction cannot live (pdf.js is JS), which forces the split-consumer job design (ADR-010). If WebView2 rendering of pdf.js proves problematic, Electron would be the fallback, but no evidence yet.

## ADR-002: Local-first SQLite over a server database

**Context.** The target user works alone on one machine and expects their library to work offline. A server adds accounts, hosting, backups, and failure modes that do not serve the core loop.

**Decision.** SQLite file in the app data directory, WAL mode, schema migrations, no network dependency for reading or searching.

**Consequences.** Zero-latency queries and a trivially portable library. No multi-device access, no sharing, and the user is responsible for backups (addressed in M6 with backup/restore). Sync, if ever added, must be designed as an explicit layer over the local DB, not by replacing it.

## ADR-003: pdfjs-dist extraction over Python/Docling in v1

**Context.** Docling/GROBID-style extraction handles layout, tables, and reading order better than pdf.js on hard PDFs, but requires a Python runtime. v1 must ship an installer, not a toolchain.

**Decision.** v1 extracts text and per-item bounding boxes with pdf.js in a worker. A Python sidecar is deferred behind the `PdfExtractor` interface; the future implementation must return the same `text.json`/`layout.json` shape.

**Consequences.** One runtime, one installer, no model downloads. Reading order and multi-column text are heuristic; the M0.5 fixture set measures the damage. Low-text and scanned PDFs are detected and flagged rather than silently mangled. Adding Docling later costs a sidecar (~100+ MB), process supervision, and a second text model, but no downstream rewrite if the interface holds.

## ADR-004: Ground on verbatim quotes, never model-emitted offsets

**Context.** LLMs are unreliable at character offsets and page numbers, especially after normalisation. Trusting them produces highlights that drift or point at unrelated text, which destroys the product's promise.

**Decision.** The model returns claims with verbatim quotes (<= 25 words) and an optional page hint. A deterministic resolver searches normalised text, maps back to original offsets, and computes rectangles from text items. The page hint only breaks ties.

**Consequences.** The worst failure is an unresolved claim, which is visible and recoverable; the system never creates a confident wrong highlight. Requires a normalisation map, fuzzy matching, and re-anchoring, all tested in M0.5. Quote extraction quality becomes a prompt concern, and the brief schema must reject claims without quotes. Resolver bugs are contained to `lib/anchor` and measurable with fixtures.

## ADR-005: CSL-JSON as the reference pivot

**Context.** References arrive as PDFs, DOIs, BibTeX, and RIS, and must export to APA, Chicago, IEEE, Vancouver, BibTeX, and RIS. Every pair-wise converter is a maintenance trap.

**Decision.** Store CSL-JSON (`sources.csl_json`) as the authoritative record; derive searchable columns; render with citation-js.

**Consequences.** One mapping layer in and out, broad style coverage from CSL, and structured names/dates that survive round trips. CSL is verbose and some publisher-specific fields are lost; the derived columns must be kept in sync by a single function and a test. BibTeX users may find keys unfamiliar, so keys are stable and editable.

## ADR-006: Pluggable LLM providers behind one interface

**Context.** Model quality, price, and availability change monthly; users have existing keys and preferences. Hard-coding one provider would age badly and complicate tests.

**Decision.** `LlmProvider` with `models()`, `complete()`, optional streaming; Anthropic, OpenAI, Google first, mock for tests, OpenAI-compatible local endpoints later. Keys in the OS keychain.

**Consequences.** Provider-specific request/response mapping is isolated; the brief pipeline sees `CompletionResult` only. Cost tables and context limits must be maintained per model, and schema adherence varies, so the validation-retry path is mandatory. A provider outage degrades to another configured provider or a clear error, not a broken paper.

## ADR-007: FTS5 first, local embeddings deferred

**Context.** Search must work offline on day one. Embeddings would require a model runtime, an index lifecycle, and re-embedding on every note edit; semantic search is not required for the core loop.

**Decision.** SQLite FTS5 over titles, authors, abstracts, page text, and notes. No vector store in v1.

**Consequences.** Sub-200 ms keyword search with snippets, no model download, trivial backup. Users cannot search by meaning; queries must share tokens with the text. The schema keeps `contentHash` and per-page text, so an embedding index can be added later without re-extracting. Revisit after beta if keyword search is the top complaint.

## ADR-008: React Flow for the board

**Context.** The board needs pan/zoom, draggable nodes, edges, groups, minimap, and accessible focus handling. Building this from scratch is weeks of work and a source of subtle bugs.

**Decision.** `@xyflow/react` 12.x with custom paper/note/group nodes, persistence in `board_nodes`/`board_edges`, and debounced position writes.

**Consequences.** Mature interaction model and a small API surface; positions are plain numbers we own. The library's DOM structure constrains accessibility; keyboard navigation and labels are added around it. Board state is not the source of truth for papers or notes, only placement and relations, so a board reset never loses library data.

## ADR-009: No auth, no sync, no collaboration in v1

**Context.** Accounts and sync imply a server, identity, conflict resolution, encryption, and support. The product thesis is local trust and traceability, not teamwork.

**Decision.** Single-user local app. No login, no cloud storage, no sharing links, no real-time collaboration.

**Consequences.** The security surface is the local machine, the metadata APIs, and the chosen LLM provider. Backup/restore and export are the sharing mechanisms. Multi-device users will be underserved; the schema uses UUIDs and ISO timestamps, and every row has a stable id, so a future sync layer is not blocked by the data model.

## ADR-010: One SQLite job queue with two consumers

**Context.** Extraction, LLM calls, and citation rendering need JavaScript (pdf.js, provider SDKs, citation-js), while file operations, metadata lookup, and backups fit Rust. Two independent queues would duplicate leases, progress, and retry logic.

**Decision.** One `jobs` table. Rust and the renderer each claim only their kinds, using the same lease protocol; expired leases are retried. The renderer claims on startup and on a `jobs:queued` event, with a 2 s fallback poll.

**Consequences.** One place to inspect failures and progress, and work survives window reloads because state is in SQLite. The renderer must be open for extraction and briefs; the UI shows "waiting for reader" if a job is queued while no window is active, which is always true in a desktop app. A future background mode or Python worker can claim its own kinds without changing the protocol.

## ADR-011: Local model via Ollama, loopback from the Rust shell

**Context.** Brief generation needs a no-key path that works on a normal laptop, including for users who will not create a hosted account. Ollama is the common way to run small models locally on Windows, so it is the least surprising external dependency for that path.

**Decision.** An external Ollama install is the local model runtime: keyless, selected explicitly in Settings, default model `qwen3:4b`. The HTTP call runs in the Rust shell, not the renderer, because Ollama's CORS policy rejects the Tauri webview origin and the renderer's LLM timeout is 120 s. The endpoint is fixed at `http://127.0.0.1:11434` with redirects disabled and a 600 s timeout. The provider carries its own prompt budget (2000 characters per section, 2500 output tokens) so a brief fits an 8k context. Selecting Local is explicit and there is no automatic fallback between local and hosted providers. A bundled llama.cpp/GGUF runtime is deferred.

**Consequences.** The user installs Ollama and pulls a 2.5-5 GB model outside the installer, a one-time step the Settings card explains. Quality and latency are below hosted models, and that is stated rather than hidden. The installer gains no model runtime or weights. The renderer/desktop split is documented (ARCHITECTURE sections 2, 3, 8), so it is not a surprise later. A future bundled runtime needs its own ADR.

## ADR-012: On-demand portable Ollama runtime

**Context.** ADR-011 made an external Ollama install the local runtime, which still asks the user to install and update a second application. The installer must stay small, so the runtime and weights cannot ship with it. A normal laptop with a network connection can fetch both once.

**Decision.** On first local use the app downloads the pinned portable `ollama-windows-amd64.zip` (Ollama v0.40.17, 1,618,522,644 bytes, SHA-256 pinned in `src-tauri/src/local_runtime/mod.rs`), verifies size and hash, and unpacks it under `<app local data dir>/runtime/ollama/<version>/`. An Ollama already running on `127.0.0.1:11434` is preferred and nothing is started; otherwise the app runs its own `ollama.exe serve` on a private loopback port (`11435`-`11445`, or an OS-assigned one) with `OLLAMA_HOST` on that port, models under `<app local data dir>/models`, `OLLAMA_NO_CLOUD=1`, an 8192 context, one loaded model and one parallel request, no console window, and the child killed on application exit. The model is pulled separately with `POST /api/pull`. The installer ships no runtime; a bundled offline installer is deferred.

**Consequences.** First setup downloads about 1.6 GB (runtime) and about 2.5 GB (model) and needs roughly 7 GB free while it runs. Antivirus and firewall software may scrutinise the download and the spawned child, and a child process can outlive a crash without the exit hook. The app owns the runtime version, so a runtime update is an app release rather than a user action. The model stays on disk after uninstall by default because the app data directory is not removed automatically. Offline first-run and a bundled installer remain open, and need their own ADR.

## ADR-013: Per-platform portable Ollama runtime

**Context.** ADR-012 shipped a single portable runtime, the Windows zip, so macOS and Linux fell back to a manual Ollama install and a probe of `127.0.0.1:11434`. That split one feature into a managed path on one platform and an unmanaged one on two others, and the fallback was the step ADR-012 existed to remove.

**Decision.** Pin one archive per platform family from the same Ollama v0.40.17 release, each with the byte count and SHA-256 published in the release's `sha256sum.txt`: the Windows zip (`ollama-windows-amd64.zip`, `ollama-windows-arm64.zip`), the universal macOS `ollama-darwin.tgz`, and the Linux `ollama-linux-amd64.tar.zst` / `ollama-linux-arm64.tar.zst`. zstd is decoded in pure Rust with `ruzstd`, which sets the MSRV at 1.87. Extraction keeps the archive's own shape — `ollama.exe` on Windows, a flat bundle on macOS, and `bin/` plus `lib/ollama/` on Linux, where the binary finds its runner libraries at `<exe dir>/../lib/ollama` — rejects absolute paths, `..` and drive prefixes, skips symlinks, and preserves the tar header's mode so the Linux binary stays executable. The result is the same everywhere: `<app local data dir>/runtime/ollama/<version>/`, an already-running Ollama on `127.0.0.1:11434` preferred, else a private `serve` on a loopback port, `OLLAMA_NO_CLOUD=1`, models under the app local data dir, and the child killed on exit. A platform with no pinned archive says so and uses an external server.

**Consequences.** One code path with a per-platform table replaces a Windows-only one, so a runtime update remains an app release on every platform. The download is about 180 MB on macOS against roughly 1.5 GB on Linux and 1.6 GB on Windows, and the model (~2.5 GB) still needs the network; the installer ships no runtime either way. Windows arm64 is covered by the same table rather than a special case. macOS and Linux remain unproven until a build runs there: the archives and the extraction code were exercised on a Windows host, not the resulting application. Offline first-run and a bundled installer still need their own ADR.

## ADR-014: No job runner in v1

**Context.** ADR-010 chose one SQLite job queue with Rust and renderer consumers, but no runner or writer exists. Brief generation runs synchronously in the renderer with visible phases, PDF extraction runs in a renderer worker and OCR on the renderer's main thread (tesseract.js runs its own worker), and import queues live in the dialog. Shipping a runner now would duplicate those paths before a consumer needs it.

**Decision.** v1 ships without the `jobs` runner. ADR-010 stays the target design; the `jobs` table and kind column remain reserved, and no code may pretend to enqueue.

**Consequences.** No cross-restart resume and no work while the window is closed; cancellation is per renderer path. When generation, export or OCR move off the renderer, the runner lands with them and this ADR is superseded.

## ADR-015: No server-state library in v1

**Context.** Services own I/O behind zod and features hold React state; the app has no server, so "server state" is the local database behind IPC. TanStack Query would add a cache, retry and invalidation layer over commands that are already typed.

**Decision.** No TanStack Query (or equivalent) in v1. Features re-read explicitly after mutations.

**Consequences.** More explicit refresh code and no background refetch; a smaller dependency surface and one obvious source of truth per screen. Revisit in a dedicated task if cross-screen invalidation (library, reader, board, search) starts causing stale views.

## ADR-016: `exactOptionalPropertyTypes` stays off

**Context.** The project already requires `strict`, `noUncheckedIndexedAccess` and `verbatimModuleSyntax`; `exactOptionalPropertyTypes` would force every optional field to spell out `| undefined`, which is noisy against zod-inferred payloads and React props that routinely pass `undefined` explicitly.

**Decision.** Keep it off. Where the distinction matters (persisted shapes, IPC payloads), write `| undefined` explicitly and validate with zod.

**Consequences.** Optional-property widening can be missed by the compiler at object-literal boundaries; zod parsing at every boundary covers the cases that matter. A dedicated typing task can turn it on later.

## How decisions change

Propose a new ADR in a PR that names the decision it supersedes. The discussion lives in the PR; the ADR records only the outcome, the alternatives that lost, and the trigger for revisiting. An accepted ADR is never edited to reverse itself: add a new one, mark the old `superseded`, and update the table.

Review the table at each milestone boundary. An ADR whose assumptions no longer hold (for example, quote resolution failing the M0.5 gate) is reopened before dependent work continues, not after.
