# researchSpace

**A local-first desktop workspace for reading, verifying, and organizing academic papers.**

Import PDFs, DOIs, or arXiv links; read papers alongside structured briefs where every claim is backed by a verbatim quote from the text; highlight and annotate directly on the page; write Markdown notes with passage-level citations; map relationships on a spatial board; and export bibliographies in standard academic formats.

> **Core rule:** Every generated claim must carry a verbatim quote from the paper, resolved locally to exact page coordinates. Grounding is verified by the app, not trusted from the model.

![researchSpace three-pane reader showing section rail, grounded brief with verbatim quote verification, and highlighted passage](docs/screenshots/reader.png)

---

## What you can do

### Read with verifiable briefs
- **Three-pane reader:** Section outline and annotations on the left, structured brief in the middle, virtualized PDF viewer on the right.
- **Click-to-verify grounding:** Every brief claim includes verbatim quote evidence with exact/fuzzy match verification, confidence score, and page coordinates. Click any claim or quote to jump straight to that sentence in the document.
- **Coverage & repair:** Each brief reports its grounding coverage percentage and flags weak sections so you can regenerate individual sections without re-running the whole paper. Long papers are briefed section by section with overlapping chunking so mid-section findings are not truncated away.
- **Built-in offline OCR:** Scanned or image-only PDF pages are detected automatically and recognized locally with bundled Tesseract assets, preserving word-level bounding boxes for highlights and anchors.
- **Highlights & annotations:** Highlight passages in four colors, attach comments, filter by color, and jump directly between the annotations rail and the exact passage on the page.

### Manage a local research library

![researchSpace library showing papers, reading statuses, tags, DOI/arXiv import, and project scoping](docs/screenshots/library.png)

- **Fast import:** Drag and drop PDFs or add papers by DOI or arXiv URL with automatic Crossref and arXiv metadata lookup.
- **Organization:** Filter by reading status (`Unread`, `Skimming`, `Read`), tags, and **Projects** that scope the library, reader, board, notes, and search.
- **Integrity:** Deduplicate by SHA-256 hash and DOI, edit metadata inline, and search the entire library offline via SQLite FTS5.

### Map papers and ideas on a spatial board

![researchSpace spatial board connecting papers and notes with labeled relationships](docs/screenshots/board.png)

- Arrange papers, notes, and freeform cards on a persistent canvas.
- Draw labeled links (`Cites`, `Extends`, `Supports`, or custom labels) between papers and notes, and open any card straight into the reader or note editor.

### Write notes with passage-level citations & export

![researchSpace Markdown note editor with citation backlinks and bibliography export](docs/screenshots/notes.png)

- Write Markdown notes with `[@citekey]` references and passage-level citations that jump back to the exact sentence in the source PDF.
- Automatic backlinks show which notes reference each paper and which papers are cited in a note.
- Export whole-library, project, or cited-only bibliographies in **APA**, **Chicago**, **IEEE**, **Vancouver**, **BibTeX**, and **RIS**, or export Markdown notes bundled with a `.bib` file.

### Bring your own model — or run fully offline

![researchSpace LLM provider settings showing Anthropic, OpenAI, Google, OpenCode Go, Ollama, and offline Mock providers](docs/screenshots/providers.png)

- **Hosted providers:** Native support for **Anthropic** (`claude-haiku-5-5`, `claude-sonnet-5-5`), **OpenAI** (`gpt-6-luna`, `gpt-6.1-terra`, `gpt-6.2-sol`), **Google Gemini** (`gemini-3.5-flash-lite`, `gemini-3.8-flash`), and **OpenCode Go** (OpenAI-compatible endpoints), plus custom model IDs.
- **Local models:** Run open models privately on your own hardware via **Ollama** (`qwen3:4b`, `qwen3:8b`, `gemma3:4b`, `llama3.2:3b`) using a numbered-sentence citation prompt built for smaller models.
- **Cost visibility:** Per-model list-price estimates, monthly spend tracking, and optional monthly budget caps for metered providers.
- **Privacy by design:** PDFs, notes, and the SQLite database stay on your machine. API keys are stored in the OS credential store (Windows Credential Manager, macOS Keychain, Linux Secret Service) and never written to SQLite or logs. No accounts, no cloud sync, no telemetry.

---

## Installation

### Desktop installers
Prebuilt installers are produced by [`.github/workflows/release.yml`](.github/workflows/release.yml) on tagged releases (`v*`):
- **Windows (primary target):** `.msi` and NSIS `.exe` (Windows 10/11 x64)
- **macOS (preview):** Universal `.dmg` / `.app` (macOS 13+)
- **Linux (preview):** `.deb` and `AppImage`

See [`docs/DISTRIBUTION.md`](docs/DISTRIBUTION.md) for prerequisites, signing status, and build details.

### Run from source

**Prerequisites:** [Node.js 22.18+ LTS](https://nodejs.org/), [Rust 1.87+](https://rustup.rs/), and [Tauri 2 platform prerequisites](https://v2.tauri.app/start/prerequisites/).

```bash
git clone https://github.com/Eljowe/ResearchSpace.git
cd ResearchSpace
npm install

# Run the full desktop app (Tauri + Rust backend)
npm run tauri dev

# Or run the UI in browser mode with mocked IPC
npm run dev
```

### Build an installer locally

```bash
npm run installer:windows   # MSI + NSIS
npm run installer:macos     # .app + .dmg
npm run installer:linux     # .deb + AppImage
```

---

## Architecture & quality checks

| Layer | Technology |
|---|---|
| Desktop shell | Tauri 2 (Rust) |
| Interface | React 19, TypeScript 5.7+, Vite 7, plain CSS design tokens |
| Storage & search | Bundled SQLite with WAL mode and FTS5 (`rusqlite`) |
| PDF & OCR | `pdfjs-dist` 6, offline `tesseract.js` 7 |
| Citations & board | `@citation-js/core` (CSL + BibTeX), `@xyflow/react` 12 |
| Verification | Vitest, Playwright, Rust `cargo test`, anchor & brief eval harnesses |

```bash
npm test                                               # Unit & integration tests
npm run lint                                           # ESLint (zero warnings)
npm run typecheck                                      # TypeScript checks
npm run test:e2e                                       # Playwright e2e suite
npm run eval:anchors                                   # Quote-anchoring eval harness
npm run eval:brief                                     # Brief validation & grounding eval
cargo test --manifest-path src-tauri/Cargo.toml        # Rust backend tests
```

---

## Documentation

| Document | Description |
|---|---|
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | Process model, ingest pipeline, anchor resolution, caching, and security |
| [`docs/BRIEF.md`](docs/BRIEF.md) | Brief schema, grounding contract, validation rules, and long-document chunking |
| [`docs/DATA-MODEL.md`](docs/DATA-MODEL.md) | SQLite schema, FTS5 indexing, migrations, and CSL-JSON metadata |
| [`docs/UX.md`](docs/UX.md) | Screen layouts, keyboard shortcuts, and accessibility rules |
| [`docs/EXPORT.md`](docs/EXPORT.md) | Citation formatting, BibTeX/RIS mapping, and note export |
| [`docs/EVALS.md`](docs/EVALS.md) | Fixture benchmark suite and prompt regression workflow |
| [`docs/DISTRIBUTION.md`](docs/DISTRIBUTION.md) | Release builds, platform support, and signing |
| [`docs/DECISIONS.md`](docs/DECISIONS.md) | Architecture Decision Records (ADRs) |
