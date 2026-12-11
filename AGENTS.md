# AGENTS.md

Conventions for humans and AI agents working in this repository. Read this file, the task in `TASKS.md`, and the relevant doc under `docs/` before changing code. If the task contradicts these conventions, stop and report the conflict.

## 1. Stack and versions

Windows 10/11 x64 is the primary target; WebView2 is assumed present, and the PDF stack needs its Chromium 125+ engine (evergreen WebView2 is well past it). macOS 13+ (universal, Safari 18 WebKit) and Linux (WebKitGTK 4.1) bundles build from the same configuration, unsigned, through `.github/workflows/release.yml`; `docs/DISTRIBUTION.md` is the reference. macOS/Linux are untested in v1.

| Layer | Choice |
|---|---|
| Shell | Tauri 2.x (Rust stable, 1.87+) |
| UI | React 19.x, TypeScript 5.7+, Vite 7.x |
| Routing | React Router 7.x (library mode) |
| Styling | Plain CSS with design tokens in `src/styles/tokens.css`; no CSS-in-JS |
| State | React state in the shell and features; services own I/O behind zod; no server-state library, no Redux |
| Validation | zod 4.x at every boundary |
| PDF | pdfjs-dist 6.x (renderer and extraction; its legacy build needs Chromium 125+ / Safari 18, hence macOS 13+ and WebKitGTK 4.1 compatibility unverified) |
| SQLite | rusqlite (bundled SQLite with FTS5), WAL mode |
| Jobs | Planned: SQLite `jobs` table with Rust and renderer consumers; no runner or writer yet |
| LLM | Pluggable `LlmProvider`; Anthropic, OpenAI, Google first; mock always available |
| Citations | `@citation-js/core` 0.7.x with `plugin-bibtex` and `plugin-csl` |
| Board | `@xyflow/react` 12.x |
| Tests | Vitest 5.x; Playwright for browser-mode e2e; `cargo test`; no DOM testing library |
| Node | 22.18+ LTS, npm 10 |

If a version must change, change it in one commit with the reason, and update this table.

## 2. Commands

Run from the repository root.

Milestones in brackets record when a command arrived; a row marked `(not installed)` does not exist yet and is not part of the definition of done until it does.

| Command | What it does |
|---|---|
| `npm run dev` | Vite dev server only; Tauri IPC is mocked in the browser |
| `npm run tauri dev` | Full desktop app with Rust backend [M0] |
| `npm run build` | `tsc --noEmit` then Vite production build |
| `npm run tauri build` | Windows installer (MSI/NSIS) [M0] |
| `npm run installer:windows` | Windows release build: MSI + NSIS [M6-11] |
| `npm run installer:macos` | macOS release build: `.app` + `.dmg` (host architecture) [M6-11] |
| `npm run installer:linux` | Linux release build: `.deb` + AppImage [M6-11] |
| `npm test` | Vitest unit + integration tests, single run |
| `npm run test:watch` | Vitest watch |
| `npm run test:e2e` | Playwright against `npm run dev` with mocked IPC [M1] |
| `npm run lint` | ESLint flat config, zero warnings allowed |
| `npm run typecheck` | `tsc --noEmit` for the app, then `tsc -p tsconfig.scripts.json --noEmit` for `scripts/` and the eval specs |
| `npm run format` | Prettier write; `format:check` in review |
| `npm run fixtures:fetch` | Download eval PDFs into gitignored `tests/fixtures/pdfs/` [M0.5] |
| `npm run eval:anchors` | Run the anchor fixture eval and print metrics [M0.5] |
| `npm run eval:reanchor` | Run the reanchor fixture eval: re-found rate, orphans, latency |
| `npm run eval:brief` | Recorded-response brief eval over `tests/fixtures/llm/brief/`: acceptance and issue-code parity, quote coverage, resolution latency [M2] |
| `npm run eval:ocr <pdf>` | OCR eval over one PDF: thin pages, characters recognised, chars/second, ms/page, and word and character accuracy against a supplied ground truth or the PDF's own text layer, plus the anchor resolve rate over sampled reference sentences [M8-06] |
| `cargo test --manifest-path src-tauri/Cargo.toml` | Rust tests [M0] |
| `cargo clippy --manifest-path src-tauri/Cargo.toml -- -D warnings` | Rust lint [M0] |

A task is not done while any of these fail for code you touched.

Dev servers are single-instance on strict port 5173: close the browser dev server (`npm run dev`) before `npm run tauri dev`; the VS Code tasks `dev browser` / `dev desktop` guard this.

## 3. Directory map

```
src/
  main.tsx                 React entry
  app/                     Shell, router, providers, error boundary
  features/                One folder per screen/domain (library, reader, notes, board, search, settings)
  components/              Shared presentational components
  lib/                     Pure TypeScript: no React, no Tauri, no I/O, deterministic
  services/                I/O boundaries: typed IPC, PDF, LLM, export, files
  db/                      TS types mirroring SQL rows and query helpers over IPC
  workers/                 Web workers (pdf extraction)
  styles/                  tokens.css, base.css
src-tauri/
  src/main.rs              Tauri entry, plugin registration
  src/commands/            #[tauri::command] handlers; thin, validated, no business logic
  src/db/                  Connection, migrations runner, queries
  src/store/               App data dir, atomic file writes, path guards
  src/jobs/                (planned) job runner and per-kind handlers; no module yet
  src/ingest/              PDF extraction, text assembly, hashing
  migrations/              NNNN_name.sql, forward-only
prompts/                   Versioned prompt markdown (brief.v1.md, ...)
docs/                      Design documentation
tests/
  unit/                    Vitest unit tests, mirroring src/lib
  integration/             Tests across services with fake IPC/SQLite
  evals/                   Fixture-driven anchor and brief evals
  e2e/                     Playwright specs
  fixtures/                Committed manifests; PDFs gitignored
scripts/                   Fixture fetch, release helpers
.github/workflows/         Release builds per platform (tags v*)
```

Rules: `src/lib/**` may import only from `src/lib/**`. `src/services/**` may import `lib` and Tauri APIs. Feature pages import services directly (`src/features/notes/api.ts` is the only per-feature data module); nothing outside `src/services` calls `invoke`. Rust commands may call `db`, `store`, `ingest` (and the planned `jobs`); the reverse is forbidden.

## 4. TypeScript rules

`tsconfig.json` enables `strict`, `noUncheckedIndexedAccess`, `noUnusedLocals`, `noUnusedParameters`, `noImplicitOverride`, `noFallthroughCasesInSwitch`, `verbatimModuleSyntax`.

Neither `exactOptionalPropertyTypes` nor a server-state library (`@tanstack/react-query`) is in use; adding either is a separate decision with its own task and dependency note.

- No `any`. Use `unknown` plus a zod schema at the boundary. Justified `as` needs a one-line comment and a runtime check.
- No non-null assertions outside tests. Narrow explicitly.
- Model state as discriminated unions (`{ status: 'ready'; data: Brief } | { status: 'failed'; error: AppError }`), not boolean soup.
- Use `type Result<T, E = AppError> = { ok: true; value: T } | { ok: false; error: E }` for fallible pure functions in `lib/`.
- Parse every external input with zod: Tauri command payloads and responses, LLM output, JSON files on disk, settings, URL params, citation records, eval labels.
- Numbers from SQLite are `number`; ids are strings (UUIDv7). Dates cross boundaries as ISO-8601 UTC strings (`2026-11-21T10:00:00.000Z`), never `Date` objects in persisted shapes.
- Keep functions small and named after what they return. No classes except error types.
- `lib/text/*` and `lib/anchor/*` must stay allocation-conscious and synchronous; they run inside workers and evals.

## 5. Rust rules

- Commands return `Result<T, CommandError>` where `CommandError` serialises `{ code, message, details? }`. No `unwrap`/`expect` in command paths.
- Validate every command argument (paths, ids, sizes) before touching disk. Paths are resolved under the app data dir; reject `..`, absolute paths, and symlink escapes.
- Use `thiserror` internally, map to `CommandError` at the edge.
- SQL uses prepared statements with named params; no string interpolation of values.
- Long work never blocks a command: enqueue a job and return its id. No runner and no `jobs` writer exists yet (the queue is planned, `docs/ARCHITECTURE.md` section 9), so until it lands long work runs inline in a command or the renderer; do not "comply" by calling a queue that is not there.
- Migrations are embedded with `include_str!` and applied in order inside a transaction.

## 6. Tests

- Unit tests live in `tests/unit/<mirror path>.test.ts`. Integration in `tests/integration/`. Eval specs in `tests/evals/`.
- Every pure function with branching gets a table-driven test. Every bug fix gets a regression test named after the bug.
- No network in unit tests. Metadata and LLM tests use recorded fixtures under `tests/fixtures/http/` and `tests/fixtures/llm/`.
- Rust unit tests live in `#[cfg(test)]` modules; DB tests use a temp file database, never `:memory:` when WAL behaviour matters (use a temp dir).
- Do not assert on full JSON snapshots of LLM output; assert on parsed fields.
- Golden anchor expectations are char ranges in the normalized fixture, not screenshots.

## 7. Recipes

**Add an LLM provider.** Implement `LlmProvider` in `src/services/llm/<id>.ts` (`id`, `models()`, `complete()`), register it in `src/services/llm/registry.ts`, add a keychain account in `src-tauri/src/secrets.rs`, extend the settings zod schema, add a recorded-response test, and add the provider to the EVALS matrix. A keyless local provider (`ollama`) skips the keychain account and runs its HTTP call in the Rust shell; its tests inject the transport. Providers never receive more than the prompt assembled by `buildBriefPrompt`; no hidden context.

**Add an exporter.** Pure `renderX(items: CslItem[], opts): string` in `src/lib/export/`, register in `src/lib/export/registry.ts`, add a round-trip fixture test, add the format to the export dialog and `docs/EXPORT.md`. Exporters may not read files or settings.

**Add a route.** Add a lazy route in `src/app/router.tsx`, a nav entry, an empty state, a document title, and a Playwright smoke test. Deep links must survive reload.

**Add a migration.** Create `src-tauri/migrations/NNNN_short_name.sql` with the next number; never edit an applied file. Add the matching TS row type and a migration test that opens a v(N-1) fixture database and upgrades it.

**Add a job kind (planned; no runner yet).** There is no `src-tauri/src/jobs/` module and nothing claims a job, so this recipe describes the shape once the queue lands: add the kind to the `jobs.kind` CHECK (new migration), a handler in `src-tauri/src/jobs/handlers/`, registration in the runner, progress events, a cancellation test, and a UI state for failure. Until then, a new long-running task is a command or a renderer path, not a job.

**Change a prompt.** `brief@7` is the current version. Copy `prompts/brief.vN.md` to `prompts/brief.v(N+1).md`, bump `PROMPT_VERSION` in `src/services/llm/prompts.ts`, update `docs/BRIEF.md`, and include the metric delta in the PR body. Run the unit brief suites (`tests/unit/brief/`, `tests/unit/services/llm/brief.test.ts`, `tests/unit/services/llm/prompts.test.ts`), `npm run eval:brief` and `npm run eval:anchors`, and include both eval outputs in the PR body. `npm run eval:brief-live` runs one paper against a live endpoint and needs credentials. Never edit a released prompt in place; cache keys depend on the version string.

## 8. Prompt and cache rules

- `PROMPT_VERSION` is `brief@N` and is stored on every brief row and in every cache key.
- The local prompt profile uses `brief-local@N` (`brief-local@4` today), stored on local brief rows and in their cache key; changing either prompt file bumps its own version, so one family's change cannot silently reuse the other's cache.
- The brief cache key is `(contentHash, promptVersion, model)`. Changing the prompt without bumping the version invalidates trust in the evals, not just the cache.
- Prompt text lives in `prompts/`, not in TS template literals. Variable interpolation is documented at the top of each prompt file.
- The grounding rule is part of the prompt and the validator: claims must carry verbatim quotes of at most 60 words and 500 characters; a quote is rejected if either bound is exceeded.

## 9. Secrets, PDFs, and personal data

Never commit or paste into logs:

- API keys or `.env` files. Keys live in the OS keychain (Windows Credential Manager) under `researchSpace/<provider>`; settings store only a key reference.
- PDFs, extracted text, briefs, notes, databases, or backups from a real library. Fixture PDFs are downloaded by script and gitignored; only manifests and hashes are committed.
- Prompt bodies containing paper text in error reports. Log lengths and hashes, not content.

If a task requires a secret, stop and ask the user to enter it through the app's settings, not in chat.

## 10. Definition of done

A task is complete only when all of these hold:

1. The acceptance check in `TASKS.md` passes, and the PR/commit message records how it was verified.
2. `npm run lint`, `npm run typecheck`, and `npm test` pass; `cargo test` and `cargo clippy -D warnings` pass if Rust changed.
3. New pure logic has unit tests; fixed bugs have regression tests.
4. New boundaries use zod; no new `any`; no `unwrap` in Rust commands.
5. UI work covers empty, loading, and failed states, is keyboard reachable, and has visible focus.
6. `docs/ARCHITECTURE.md`, `docs/DATA-MODEL.md`, or `docs/UX.md` updated when behaviour, schema, or interaction changed.
7. No secrets, PDFs, databases, logs, or generated exports in the diff.
8. The task id appears in the commit footer.

## 11. Commits and branches

Conventional Commits, imperative mood, one task per commit:

```
feat(anchors): resolve quotes with fuzzy fallback

Implements exact and fuzzy resolution with page-hint tiebreak.
Task: M0.5-01
```

Allowed scopes: `app`, `library`, `reader`, `anchors`, `brief`, `llm`, `notes`, `board`, `export`, `db`, `jobs`, `ingest`, `settings`, `docs`, `deps`, `ci`. Types: `feat`, `fix`, `test`, `docs`, `refactor`, `perf`, `build`, `chore`.

Do not reformat unrelated files in a task commit. Do not add dependencies without naming them in the task or asking first.
