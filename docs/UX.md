# UX

## 1. Principles

- One primary action per screen. The library imports; the reader reads; nothing competes with the paper.
- Provenance is always visible, never modal. A claim carries its quote inline in the row and its page in text.
- The PDF is never replaced by the brief. Brief and paper sit side by side; jumping moves the paper, not the brief.
- Failures are states, not alerts. Every async surface has empty, loading, partial, and failed variants.
- Keyboard first for the reading loop; pointer for arranging the board.
- Windows conventions (Ctrl, not Cmd). Shortcuts are listed in the app under `?`.

## 2. Screens

| Screen | Route | Purpose |
|---|---|---|
| Library | `/library` | Browse, filter, import, open papers |
| Reader | `/reader/:sourceId` | PDF + brief + sections + annotations |
| Notes list | `/notes` | All notes, search, create |
| Note editor | `/notes/:noteId` | Markdown editing, citations, backlinks |
| Board | `/board` | Spatial arrangement of papers and notes |
| Search | `/search?q=` | Search across papers and notes |
| Settings | `/settings/:tab?` | Providers, models, storage, privacy, appearance |
| Import dialog | overlay on Library | Drop zone and Browse, PDF paths list, URL tab, queue |

The shell is constant: title bar with app mark, primary nav (Library, Board, Notes), a search field, the project chip, and a settings button. The search field opens the command palette with `Ctrl+K`.

## 3. Library

```
+--------------------------------------------------------------------------+
| researchSpace    Library   Board   Notes          [Search papers  Ctrl+K] |
+-------------------+------------------------------------------------------+
| COLLECTIONS       |  All papers (128)            [Import v]   Sort: Added |
|  All papers   128 |  [Search in library...]      Status: Any  Tag: Any   |
|  Starred       12 |  +------------------------------------------------+  |
|  Read later     9 |  | [ ] Attention Is All You Need       2017  o read |  |
|  Transformer    34|  |     Vaswani, Shazeer, Parmar...     arXiv  86%   |  |
|  Methods        21|  | [ ] BERT: Pre-training of Deep...  2019  o skim |  |
|                   |  |     Devlin, Chang, Lee...           ACL    78%!  |  |
| TAGS              |  | [ ] Estimating the Reproducibility 2015  o new  |  |
|  #theory      (14)|  |     Open Science Collaboration      Science  --  |  |
|  #nlp         (22)|  +------------------------------------------------+  |
|  #to-read     (31)|  128 papers - 3 importing - 2 need attention         |
+-------------------+------------------------------------------------------+
```

- Row: checkbox, title (one line, ellipsis), authors (one line), year, venue, reading-status dot, coverage badge or `--`.
- Coverage `< 80%` shows amber with `!`; clicking opens the coverage panel.
- Selected row shows a right-side inspector when the window is >= 1280 px; below that, the inspector is a drawer. Inspector: metadata, abstract, tags, collections, reading status, actions (Open, Generate brief, Export citation, Delete).
- Delete is in the inspector only. It opens an inline confirmation: “Delete “<title>”? Its notes and briefs stay; the PDF stays on disk.” Cancel keeps the paper; confirming soft-deletes it, clears the selection, drops the row and its counts, and shows a notice naming the paper. A failure stays inline in the inspector.
- Sorting: Added, Title, Year, Last read. Filters combine: status, tag, collection, has PDF, metadata incomplete.
- Bulk actions on selection: add to collection, tag, set status, export, delete.

### 3.1 Project switcher

Projects scope the library, notes, board and search without splitting the data; a paper can be in several projects. v1 runs as one implicit library; this is the v2 design (PLAN section 8, TASKS M7).

- Placement: a project select at the top of the library rail, above COLLECTIONS, and the same control as a global chip in the top bar that shows the active project on every screen. Both open one menu: the live project list, "All projects", and "Manage projects" (create, rename, archive).
- Default and scope: "All projects" is the initial state and shows everything. Choosing a project scopes the library list (member papers only), the collections tree (that project's collections plus the unfiled ones), the notes list, the board canvas and search.
- Persistence: the active project id is stored in settings as `projects.activeId` and restored on launch; an archived or missing project falls back to "All projects" with a one-line notice.
- Keyboard: the chip is a button with `aria-haspopup="listbox"`; arrow keys move in the menu, `Enter` selects, `Esc` closes and returns focus. The rail select is a native `<select>` in the tab order (nav, then project, then collections). Both announce the change in a live region ("Project: Thesis, 34 papers").
- Search: results are scoped to the active project; the results header carries an "All projects" toggle that widens the same query without switching the active project.
- Briefs: unaffected. A brief hangs off a source and its content hash, so switching projects never regenerates or re-prices one; the same brief shows in every project the paper belongs to.
- Empty state: "This project has no papers yet - import or add from the library." Two actions: Import (opens the dialog with this project preselected) and Add from library (opens a picker over all papers).

## 4. Import

Dialog has three inputs in one surface: a drop zone with Browse, a PDF paths list, and a URL field (`https://` only) on its own tab. All three feed one queue, and dropping anything on Library also opens the dialog. The header carries a compact `✕` button labelled "Close import dialog"; that button and `Esc` close the dialog, and the export dialog uses the same convention.

The drop zone reads "Drop PDFs here, or browse". On desktop, Browse opens the native OS file picker (PDF filter, multiple selection) and the chosen absolute paths join the same queue as a drop; browser mode keeps the hidden file input instead. Next to the drop zone, the desktop paths field is a multi-line monospace textarea, one absolute path per line, for files already on disk.

```
+--------------------------------------------------------------+
| Import papers                                            [x] |
|                                                              |
|   +------------------------------------------------------+   |
|   |  Drop PDFs here, or browse                           |   |
|   +------------------------------------------------------+   |
|                                                              |
|   PDF paths - one absolute path per line                     |
|   +------------------------------------------------------+   |
|   | C:\Papers\attention.pdf                              |   |
|   | C:\Papers\wickström.pdf                              |   |
|   +------------------------------------------------------+   |
|                                                              |
|   Queue                                                      |
|   attention.pdf        copying...        [cancel]            |
|   10.48550/arXiv.1706.03762  metadata...  [cancel]           |
|   resnet.pdf           done   [Open]                         |
|   scanned.pdf          needs attention: no text layer        |
+--------------------------------------------------------------+
```

Drop feedback is explicit: a drop with no PDFs reports "Only PDF files can be imported; N dropped items were skipped." If drag-and-drop registration fails, the dialog says "Drag and drop could not start on this system — use Browse… instead." Paths are checked for an absolute-path prefix, a `.pdf` extension, and the 200 MB cap only, so a non-ASCII path such as `wickström.pdf` imports normally.

Import states per item: `queued`, `copying`, `hashing`, `metadata`, `extracting` (with page progress), `indexing`, `done`, `duplicate` (with Open existing), `needs_attention` (encrypted/scanned/corrupt), `failed` (retry). Rows never disappear on failure; they stay with an action.

## 5. Reader

Three panes, resizable, widths persisted per window size. Minimum window 1100 px; below that the rail collapses to icons and the brief can be toggled.

```
+--------------------------------------------------------------------------+
| < Library   Attention Is All You Need            [Brief v]  [Aa]  [...]  |
+------------+---------------------------------+---------------------------+
| SECTIONS   | BRIEF           91% grounded    |  Page 3 / 15   [-][Fit][+]|
|            |                                 | +-----------------------+ |
| Abstract   | TL;DR                           | |                       | |
| 1 Intro    | The paper proposes the Transformer| |   (PDF page)         | |
| 2 Background| architecture, replacing recurrence| |                       | |
| 3 Model  > | with self-attention...          | |   highlighted sentence| |
|   3.1 Enc  |                                 | |   with yellow overlay | |
|   3.2 Dec  | 3 Model                         | |                       | |
| 4 Results  | Summary: encoder/decoder stacks..| |                       | |
| 5 Conclusion|  * The encoder maps input ...   | |                       | |
| References |    [quote] p.3                  | |                       | |
|            |  * Multi-head attention ...     | |                       | |
| ANNOTATIONS|    [quote] p.4                  | +-----------------------+ |
|  p.3 note  |                                 |  [thumbnails strip]       |
|  p.4 high  | TERMS  OPEN QUESTIONS           |                           |
+------------+---------------------------------+---------------------------+
```

Status: `/reader` and `/reader/src-001` render the offline stub document so the claim-to-highlight interaction works without a file. A routed library paper opens its stored PDF through the pdf.js viewer; when the stored file cannot be read, the document pane shows the typed reason instead of the sample text. The browser preview cannot read stored files and says so, pointing at the desktop app.

### 5.1 Rail

- Sections tree from detection, indented by level; current section highlighted from scroll position.
- Toggle between Sections and Annotations; annotations listed by page with colour dot and first words.
- Clicking a section scrolls the PDF to its start; clicking an annotation jumps to its rects.
- Footer: "N pages - M annotations - Reading: skimming" with a status menu.

### 5.2 Brief pane

- Header: coverage badge, model used (small), regenerate menu (whole paper / this section).
- Header model chip reads "Local, <model>" when the brief came from Local (Ollama); hosted briefs keep their provider and model label.
- Local privacy: under the chip, one line says "Runs on this machine via Ollama; no text leaves this computer." The first-generation acknowledgement is not required for Mock or Local.
- Local generation runs one section at a time, so it can take a little longer and a weak section is skipped rather than failing the whole brief; the progress line still shows the phase and elapsed time. Hosted providers keep the single call.
- Meta line under the header: tokens, attempts, and an estimated cost for this brief, not a running total. It reads `~$0.018` for a listed hosted model, `free (local)` for Mock and Local (Ollama), `included in subscription` for OpenCode Go, and `price not listed` for a model without one. Hovering the estimate gives its basis: the stored usage times the model's list price per 1M input/output tokens.
- TL;DR in 2-3 lines; section summaries grouped by section; claims under each summary as a vertical list.
- Claim row: kind glyph (text label, not colour alone: `METHOD`, `RESULT`, `CLAIM`, `LIMIT`), claim text, quote count. Claims with unresolved quotes render with a dashed left border and "quote not found" label.
- Terms and open questions collapse at the bottom.
- If no brief: empty state with model selector, estimated cost, and one button. If brief failed: error code, message, "Try again", "Switch model".
- Either state offers a secondary "Use local model instead" button, only when the failure is `E_LLM_AUTH` (no key or a rejected key), with the hint "Runs on this machine. If it is not set up yet, Settings opens the setup." It saves the provider as Local (Ollama) with the default model and keeps the monthly budget; if the local service already has the model it generates at once, otherwise it opens Settings → Providers at the Local setup card. It is an explicit switch, never an automatic fallback, and no other error code offers it.
- Monthly budget: before Generate, Regenerate, Regenerate section and Run with provider, a nonzero budget is checked against this month's stored usage. When estimated spend has reached the budget, the brief pane shows `E_LLM_BUDGET` with "Monthly budget reached ($X of $Y). Raise it in Settings, or wait until next month." A section regeneration reports the same sentence above the retained brief. A zero budget means no limit; browser mode has no stored usage and skips the check. If the usage read itself fails, the pane says the spend could not be read and points at Settings rather than generating blind.
- Settings → Providers shows, under the monthly budget field, "This month: $X across N calls" from the same usage read, plus a note when a model has no list price (its tokens count as zero). The read happens once per session; in a browser the line says this month's spend is not available there.

### 5.3 Document pane

- Continuous vertical scroll, pages stacked with a 12 px gap.
- Toolbar: page indicator, zoom out/in, Fit width, Fit page, rotate (view only), search in document (`Ctrl+F` local), annotation colour.
- Text layer enabled for selection; selection opens a small toolbar: Highlight (4 colours), Note, Cite passage and Close. Cite passage saves the selected quote into a new or existing note and stores its anchor, so the note's Jump to passage returns to the same sentence.
- Cite passage offers the eight most recent notes of the active project plus "New note", an optional locator ("p. 12"), inline failures and a busy state. A locally picked file, a paper with no library row, or no active project explains why it cannot cite instead of creating an unattached row. The confirmation names the note and links to it with Open note.
- Annotation overlay: translucent rects, 20% opacity, multiply blend; hover raises to 35% and shows the comment; click selects and shows the inspector popover.
- Page thumbnails toggle in the toolbar; hidden by default.

### 5.4 Notes margin

- Toolbar toggle `Notes` (`aria-expanded`) opens a 300 px margin on the right; it starts closed and the choice is remembered for the session. Below 900 px the margin overlays the document instead of shrinking it.
- The margin lists the notes whose Markdown cites the open paper (`[@citeKey]`), newest first, with the title (or "Untitled note") and the first meaningful body line. The count reads "N on this paper".
- The composer requires a body; a title alone is not saved. A saved note is an ordinary note filed under the active project, and the panel appends the paper's `[@citeKey]` when the body does not already cite it, so the note is backlinked here and appears on the Notes screen. A link with no library row saves the note unlinked and says so; it never borrows the sample paper's cite key.
- Clicking a row expands an inline editor with the same 800 ms autosave as the Notes screen, `Ctrl+Enter` to save now, and `Esc` or Close to flush and collapse. Leaving the panel or opening another paper flushes the latest edit; a failed save keeps the editor open with Retry.
- Loading, empty ("No notes on this paper yet") and failed states stay inside the margin; the failed state offers Retry, and the rest of the reader remains usable.
- A passage cited from the document pane reaches this paper's notes through the note that carries its marker, and the note's Cited passages row jumps back to the anchored passage. The margin count refreshes after a save.

## 6. Claim row

Each claim is a button that shows the claim text with its quote superscripts, the kind badge and the grounding badge. The quote is shown inline in the row; there is no hover or focus popover, and clicking the row jumps to the passage (section 7).

```
+--------------------------------------------------------+
| [3] We employ a multi-head attention mechanism...      |
|     [1]  result   exact                                |
+--------------------------------------------------------+
```

Contents: claim text with one superscript per quote (the quote's page sits in the superscript's tooltip: `Quote 1, p. 4` or `Quote 2, not found`), the kind badge, and the grounding badge (`exact` / `fuzzy` / `not found`). The quote text is exposed through `aria-describedby` on the button, so screen readers get it without relying on the tooltip.

Behaviour: the row is a button, reachable with `Tab` and activated with `Enter` or `Space`; the active claim carries `aria-pressed` and the `claim--active` style. Hovering or focusing the row has no side effect.

## 7. Click-to-jump

1. Save current scroll offset of the document pane and the focused element.
2. Set zoom to Fit width (if already wider than fit, keep the user's zoom; if narrower, increase to fit).
3. Scroll the page so the union of the anchor rects is centred, clamped to page bounds.
4. Draw the anchor rects at full opacity with a 1.2 s pulse (two cycles), then settle to the normal highlight style.
5. Move DOM focus to the PDF page container with `aria-label="Page 4, highlighted passage"`; announce "Jumped to page 4" in a live region.
6. Show a small "Back to brief" button in the document toolbar and bind `Esc` to return to the saved scroll offset and the claim.

Reduced motion: no pulse; a static 2 px outline appears for 1.2 s instead. Jump duration is instant (`scrollTo` without smooth) when reduced motion is on.

Anchored passage (`?focus=<refId>`): when the ref carries an anchor, the same rules apply. Fit width is used only when the current zoom is below it; the union of the passage's rectangles is centred and pulsed, the page announces "Opened the cited passage on page N", and no pending notice is shown. "Opening the cited passage…" covers the load. A ref saved without selected text has `anchor === null` and shows the pending notice instead of a jump; a member-style `Jump to passage` link in the note editor uses this route.

## 8. Annotations

- Selection toolbar appears within 120 px of the selection, above it when space allows.
- Highlight creates an `annotation` plus an `anchor` row; note annotations open a small composer with Markdown body.
- Cite passage creates or appends to a note, writes the `note_refs` row and gives the ref one `anchor` at `quote_index = 0`; re-citing the same passage replaces that anchor instead of adding a second. A ref saved without a selection has no anchor and says "No anchor yet" in the note editor.
- Annotation inspector: colour swatches, comment editor, "Cite in note", "Delete". Deleting is immediate with a 5 s undo toast.
- Annotations are keyboard reachable from the rail; each is a button labelled `Highlight, page 4: "quote..."`.

## 9. Notes

```
+--------------------------------------------------------------------------+
| Notes            [+ New note]        [Search notes...]                   |
+---------------------+----------------------------------------------------+
| All notes      24   |  Transformer architecture and attention            |
| This week       6   |  ------------------------------------------------- |
| Linked to papers 11 |  The Transformer replaces recurrence with          |
|                     |  self-attention [@vaswani2017]. The claim that     |
|                     |  attention is sufficient is supported by ...       |
|                     |                                                    |
|                     |  > "We employ a multi-head attention..."           |
|                     |  > - p. 4  [open]                                  |
|                     |                                                    |
|                     |  References                                        |
|                     |  Vaswani et al. (2017) ...                         |
+---------------------+----------------------------------------------------+
| Backlinks: Attention Is All You Need (3 refs)  Export: MD | DOCX | PDF  |
+--------------------------------------------------------------------------+
```

- Editor is Markdown with a formatting toolbar and a live preview toggle; autosave after 800 ms idle, with "Saved 12:04" status.
- `Ctrl+Shift+C` or the `Cite` button opens the citation picker: search library, choose paper, optionally choose an annotation/claim quote, insert `[@key]` or `[@key, p. 4]`. The passage is stored in `note_refs`.
- References section is generated at the bottom of the note from cited keys; it is not editable text.
- Backlinks panel lists papers and passages referencing this note; "Open" jumps to the anchored PDF passage.

## 10. Search

Command palette (`Ctrl+K`) searches actions and recent papers; `Enter` on "Search all papers for ..." goes to `/search?q=`.

Results page groups Papers and Notes. Paper hits show title, authors, year, and a snippet with `<mark>` around the match; clicking opens the reader at the best matching page if available, otherwise page 1. Note hits show note title and snippet; clicking opens the note with the match scrolled into view.

```
+--------------------------------------------------------------------------+
| Search: "attention"                                    24 results       |
+--------------------------------------------------------------------------+
| PAPERS (8)                                                               |
| Attention Is All You Need            2017   p.2, p.4        [open]       |
|   ... replaces recurrence with self-[attention] ...                       |
| BERT: Pre-training of Deep ...       2019   p.3             [open]       |
|   ... [attention] heads ...                                               |
| NOTES (3)                                                                |
| Chapter 3 - Attention                "...the [attention] mechanism..."   |
+--------------------------------------------------------------------------+
```

Empty query shows recent searches and suggested tags. No results: "No matches for X. Search inside PDF text requires extraction to be complete."

## 11. Board

```
+--------------------------------------------------------------------------+
| Board        [+ Paper] [+ Note] [Group]   [Fit] [100%]     Auto-arrange   |
+--------------------------------------------------------------------------+
|   +----------------+          +----------------+                        |
|   | Attention...   |--------->| BERT           |     +------------+     |
|   | 2017  86%      |  cites   | 2019  78%!     |     | Theme:     |     |
|   +----------------+          +----------------+     | grounding  |     |
|          |                          |                +------------+     |
|          v                          v                                   |
|   +----------------+          +----------------+                        |
|   | Note: attn     |          | Note: pretrain |                        |
|   +----------------+          +----------------+                        |
+--------------------------------------------------------------------------+
```

- Canvas pan with drag on empty space or space+drag; zoom with wheel+Ctrl; minimap bottom-right; fit view `0`.
- Node click selects; double-click opens the paper or note; `Enter` opens the selected node. Node drag is local until drop, then one debounced update.
- Edge creation: drag from a node handle to another node; choose relation in a small menu. Edge label editable inline.
- Groups are resizable frames; dragging a group moves its children.
- Deleted papers render as a placeholder node until removed, so the board never silently loses layout.

## 12. Settings and providers

Tabs: Providers, Models, Reading, Storage, Appearance, Privacy, About.

```
+--------------------------------------------------------------------------+
| Settings                                                                 |
| [Providers] [Models] [Reading] [Storage] [Appearance] [Privacy] [About]  |
+--------------------------------------------------------------------------+
| Anthropic                                      key: stored  [Replace]    |
|   default: claude-...      200k ctx   $3 / $15 per Mtok     [Test]       |
| OpenAI                                         key: missing [Add key]    |
| Google                                         key: missing [Add key]    |
|                                                                          |
| Default model [anthropic/claude-... v]        Monthly cap [$10.00]       |
| [ ] Send an extra retry when the brief fails schema validation            |
+--------------------------------------------------------------------------+
```

Providers tab per provider: key status ("Stored in Windows Credential Manager"), model list with context and price, "Test connection", default model. Missing key shows an inline field with "Save to keychain"; the key is never displayed after save, only "Replace". Under the model field, a billing line states the same basis as the brief: the list price per 1M input/output tokens for a listed hosted model, the subscription line for OpenCode Go, the local line for Mock and Local (Ollama), or "No list price is known for this model."

**Local (Ollama).** A card, not a key form: Local shows no key fields and no "Save to keychain". It has a model selector (default `qwen3:4b`; the running server's installed models are listed first, and the suggested tags `qwen3:8b`, `gemma3:4b` and `llama3.2:3b` carry their approximate download size) and one "Set up local model" action. Both that action and a model download first open a modal info dialog: it names the two downloads (the runtime, about 180 MB on macOS and about 1.5-1.6 GB on Windows and Linux, once, from GitHub; the model, `<model>`, about its size, once, from the Ollama registry), the free space to have (about 7 GB for a 4B model including working room on Windows and Linux, less on macOS, more for a larger model) and the few minutes it takes, and says the app then starts a private server on this machine. It also says there is no separate Ollama install and no API key, the runtime is not bundled with the installer, paper text never leaves the computer, a cancelled download resumes by starting setup again, and the files live under the app's local data folder and can be removed there. "Start setup" (primary) begins it; "Not now", Cancel and Esc close the dialog and download nothing; focus moves into the dialog and back to the trigger, and it is a `role="dialog"` with `aria-modal="true"`. The install stage's paragraph on the card is one sentence about the one action and that nothing is bundled, because the sizes and caveats now live in the dialog. Setup runs through visible stages: runtime download with byte progress and Cancel, automatic private server start, model pull with progress and Cancel, then Ready with the endpoint, who serves it (your installed Ollama or the app's private one) and the installed models. An Ollama already running on `127.0.0.1:11434` is used as-is, without the runtime download or a server start, and the model pulls into that install's store. A failed step shows one plain sentence and "Try again"; browser mode says local models need the desktop app. A 4B model needs roughly 4-5 GB of RAM, and the first generation waits while the model loads into memory.

Privacy tab states, in plain text: "Papers stay on this machine. Briefs send the text of selected sections to the provider you choose; Local (Ollama) keeps the call on this machine. Metadata lookups send DOIs/titles to Crossref and arXiv. No telemetry." First-time local setup downloads the Ollama runtime from GitHub and the selected model from Ollama's registry; neither carries paper text, and afterwards the model runs on this machine. Storage shows data dir, size, backup, restore, purge deleted. It lists backups in the app data directory and, below that, accepts an absolute folder path with "List backups there"; each listed backup has its own Restore, which uses the same confirmation, safety copy and result summary as the app-data list. After a restore the panel says to restart the app if any screen still shows the old library.

### 12.1 Splash screen

Startup shows a frameless splash window until the database opens and migrations finish, including the first run, so the first paint is the app's own and startup reads as fast rather than blank.

- Content: the wordmark `researchSpace` with a small `<version>` chip beside it (both kept in step with `tauri.conf.json`), one status line that steps through `Opening database`, `Applying migrations`, `Ready`, and a single progress track that fills as phases pass (15% / 55% / 100%). No controls while it runs; the only interactive state is failure.
- Visuals: a fanned stack of three paper sheets drawn as inline SVG, the front sheet in the accent colour with faint text lines, over a soft radial accent glow and a vertical gradient that lifts the top of `--bg` toward `--panel-2`. A short muted tagline, "Your local-first research library", closes the composition. The window stays opaque and frameless (`decorations: false`); every colour comes from `src/styles/tokens.css` and nothing is fetched.
- Motion: the sheets drift slowly and out of step (5.6 s cycle) and the window fades in over ~190 ms. The progress track animates its width over 300 ms.
- Reduced motion: under `prefers-reduced-motion: reduce` the sheet drift, the fade and the status pulse are disabled; the progress track still advances by phase and the status text still updates.
- Behaviour: the frontend emits `app:ready` when startup completes and the splash closes; a 10 s hard cap closes it and reveals the main window regardless; a startup failure keeps the splash up with the error code and an Exit button.
- Handover: the main window stays hidden until it has painted, so the splash closes onto content and never onto a white frame. Readiness is announced after the first route has painted, not when the shell mounts, so a lazy route chunk cannot leave the window empty.
- Status: implemented (M6-10). `SplashPage` renders at `#/splash` in the frameless `splash` window with the paper-stack mark, wordmark, version chip, progress track and phased status line; the `app:ready` handover and the 10 s cap run in `src-tauri/src/lib.rs`, and reduced motion disables the drift, fade and pulse.

## 13. Grounding coverage badge

| Range | Style | Text | Click |
|---|---|---|---|
| >= 90% | green dot, neutral text | `91% grounded` | Breakdown panel |
| 80-89% | neutral | `84% grounded` | Breakdown panel |
| < 80% | amber, warning icon | `74% grounded` | Panel + "Regenerate weakest section" |
| 0% / no brief | grey | `Not briefed` | Generate |

Badge tooltip: `43 of 50 claims resolved (38 exact, 5 fuzzy, 7 orphaned)`. Panel lists orphaned claims with quotes and section names, plus a regenerate action per section. A paper with unresolved claims never shows a "complete" state.

## 14. Reading status

| Status | Meaning | Set by |
|---|---|---|
| `unread` | Default on import | System |
| `skimming` | Opened, not finished | Auto after 20 s and <= 60% of pages viewed, or manual |
| `read` | Finished or explicitly marked | Auto when the last page is viewed for 5 s, or manual |

Auto transitions only upgrade (`unread -> skimming -> read`) and never downgrade. A manual choice is written exactly as picked, in either direction, so the library can move a paper from `read` back to `unread`; the reader writes automatic changes through the monotonic path and the dropdown through the manual path. The status menu is in the rail footer and the library inspector.

## 15. Keyboard map

Only shortcuts wired in this build are listed; the reader's `?` sheet lists the reader-scoped ones.

| Keys | Action |
|---|---|
| `j` / `k` | Next / previous claim in the reader brief; next / previous row in the library |
| `Enter` | Jump to the active claim's quote (reader); open the selected paper (library) |
| `Esc` | Close the shortcut sheet, a dialog or popover; dismiss a selection; leave a jump; close a pane |
| `o` | Open the selected paper in the reader (library) |
| `Ctrl+K` | Focus the search box in the top bar |
| `/` | Focus the search box in the top bar (reader) |
| `Ctrl+F` | Open in-document Find in the reader |
| `n` | Open the notes margin and focus the Note title field (reader) |
| `b` | Show or hide the brief pane (reader) |
| `m` | Show or hide the notes pane (reader) |
| `?` | Show or hide the reader's shortcut sheet |
| `Ctrl+Enter` | Save the note being edited immediately |
| `Ctrl+Shift+C` | Insert a citation at the caret (note editor) |
| `0` | Fit the page in the reader |

Single-letter shortcuts are ignored while an input, textarea, select, or contenteditable has focus, and while a modifier is held.

## 16. States

| Surface | Empty | Loading | Failed |
|---|---|---|---|
| Library | Illustration-free text, "Import your first papers", drop zone button | Skeleton rows; import queue visible | DB open failure: full-screen with data dir path and "Open folder" |
| Reader | No paper: return to library | Page skeleton, "Extracting page 3 of 15" | PDF parse error code + "Re-import" |
| Brief | Model selector, cost estimate, Generate | Streaming text with a subtle caret, coverage "pending" | Error code, retry, switch model, regenerate section |
| Hosted key missing | Provider-issue block with "Use local model instead"; "Add key" stays in Settings | — | Rejected key: the same block and actions, with "Try again" |
| Search | Recent searches, tags | Inline spinner in input, results skeleton | "Search index unavailable" + rebuild action |
| Notes | "Write your first note" + create | Autosave indicator | "Could not save" with retry and local draft copy |
| Board | Drop papers here / add from library | Imported nodes fade in | Layout load failure: "Start with an empty board" |
| Export | Nothing selected: disabled with reason | Progress per format | Per-item errors listed; successful files still written |
| Local runtime download | Sizes disclosed, "Set up local model" | "Downloading the runtime", byte progress, Cancel | Fixed sentence for network, checksum or disk failure, "Try again" |
| Local server start | — | "Starting the local server" while it warms up | Fixed sentence, "Try again"; may name a port conflict |
| Local model pull | "Download <model>" | "Downloading <model>", byte progress, Cancel | Fixed sentence, "Try again"; a cancelled pull restarts from the same action |
| Local model, ready or external | "Ready" line with endpoint, who serves it (your installed Ollama or the app's private one), installed models, "Check again" | — | — |

## 17. Design tokens

CSS variables in `src/styles/tokens.css`; both themes defined, `prefers-color-scheme` by default, manual override in Appearance.

| Token | Light | Dark |
|---|---|---|
| `--bg` | `#fbfbfa` | `#16171a` |
| `--bg-elevated` | `#ffffff` | `#1f2126` |
| `--fg` | `#1b1c1e` | `#e8e6e3` |
| `--fg-muted` | `#5f6368` | `#a0a4ab` |
| `--border` | `#e2e1de` | `#2f3238` |
| `--accent` | `#2f6feb` | `#6a9bff` |
| `--warn` | `#b26a00` | `#e0a249` |
| `--danger` | `#b3261e` | `#f2776f` |
| `--ok` | `#1e7a3c` | `#5fbf7f` |
| `--highlight` | `#ffe58a` | `#7a6520` |
| `--focus` | `#2f6feb` | `#8fb3ff` |

Type: UI in Inter 14 px/1.45 (12 px secondary); document text is the PDF itself; brief body 15 px/1.6. Mono for ids, keys, and code at 13 px. Spacing scale 4, 8, 12, 16, 24, 32. Radii 6 px (controls), 10 px (panes), 999 px (badges). One shadow level for popovers: `0 8px 24px rgb(0 0 0 / 0.14)`.

## 18. Accessibility

- Visible focus ring on every interactive element: 2 px `var(--focus)`, 2 px offset; never removed without an equivalent.
- Claims are buttons with `aria-pressed` for the active claim and `aria-describedby` pointing at the quote text. Annotations are buttons with a full label including page and quote prefix.
- The coverage badge has a text label, not colour alone, and `role="status"` updates when coverage changes.
- Popovers close on `Esc` and return focus to their trigger. Dialogs trap focus and have a labelled title. The command palette is a combobox with `aria-activedescendant`.
- Minimum target 24x24 px; toolbar buttons 32x32. Text contrast >= 4.5:1; muted text on `--bg-elevated` verified in both themes.
- The reader passes a keyboard-only pass: rail, brief, document, annotations, and back-to-brief all reachable in a sensible order.
- Motion: honour `prefers-reduced-motion`; no smooth scrolling, no pulse, no node fade. The board still updates positions without animation.
- PDF content is canvas-based; the text layer remains selectable and screen readers get page text via an off-screen text layer with `aria-label` per page. Anchored passages are announced by the live region on jump.
