# UX

## 1. Principles

- One primary action per screen. The library imports; the reader reads; nothing competes with the paper.
- Provenance is always visible, never modal. A claim carries its quote inline in the row and its page in text.
- The PDF is never replaced by the brief. Brief and paper sit side by side; jumping moves the paper, not the brief.
- Failures are states, not alerts. Every async surface has empty, loading, partial, and failed variants.
- Keyboard first for the reading loop; pointer for arranging the board.
- Windows conventions (Ctrl, not Cmd). The reader lists its shortcuts in a `?` sheet; there is no app-wide shortcut sheet.

## 2. Screens

| Screen | Route | Purpose |
|---|---|---|
| Library | `/` (alias `/library`); the `*` fallback is Not found | Browse, filter, import, open papers |
| Reader | `/reader` (chooser), `/reader/:sourceId` | PDF + brief + sections + annotations |
| Notes list | `/notes` | All notes, search, create |
| Note editor | `/notes?note=<id>` | Markdown editing, citations, backlinks; opens inside the Notes screen |
| Board | `/board` | Spatial arrangement of papers and notes |
| Search | `/search?q=` | Search across papers and notes |
| Settings | `/settings` | Providers, model choice, storage, privacy |
| Splash | `/splash` (its own window) | Startup progress until the database opens |
| Import dialog | overlay on Library | Drop zone and Browse, PDF paths list, URL tab, queue |

The shell is constant: the rail carries the app mark and the primary nav (Library, Reader, Board, Notes, Search, Settings); the top bar holds the app name, the search field, the project chip and the model menu. There is no separate settings button. `Ctrl+K` focuses the search field, except while a dialog is open: the dialog keeps the keyboard, so an import in progress is never unmounted by the shortcut. The rail collapses from the panel button that leads the top bar, reachable at every width, and the choice is remembered across launches; the reader's section rail has its own `Sections` toggle and is independent of it.

The shell has four width modes, and the 640x480 window minimum lands in the tightest: `full` at 1100 px and up (the shipped look), `compact` at 900-1099 (the rail becomes icons, the app name stays and the search shrinks), `narrow` at 720-899 (the app name and the `Ctrl+K` hint go), and `tight` at 640-719 (the shortest icon rail; the project chip and model pill truncate to their caps). Every control keeps its hit area, focus ring, title and accessible name; only text gives way, and it grows back when there is room. Widths below 640 (phone widths) never render.

The top-bar status pill is a model menu. It lists the models this machine can actually run: the installed local (Ollama) tags, the models of providers with a stored key, and Mock. The current choice carries a check, and each row names its basis as a compact note (`installed`, `subscription`, the list price such as `$3 / $15 per 1M`, or `no price listed`). Choosing a row saves provider and model together through the settings store, so the shell and every screen follow without a reload. The menu also offers `Model settings…`, and it has loading (`Checking what you can use…`), empty (Mock only) and failed (one sentence with `Try again`) states. A failed first settings read turns the pill into `Models unavailable` and the menu shows the coded error with `Try again`. The chip and the model menu close when a dialog opens above them, and they are layered below dialogs so a drag-and-drop import covers nothing that can still be clicked.

## 3. Library

```
+--------------------------------------------------------------------------+
| researchSpace    Library   Board   Notes          [Search papers  Ctrl+K] |
+-------------------+------------------------------------------------------+
| PROJECTS          |  All papers (128)            [Import v]   Sort: Added |
|  All projects  128 |  [Search in library...]      Status: Any  Tag: Any   |
|  Thesis         34 |  +------------------------------------------------+  |
|  Grant          12 |  | [ ] Attention Is All You Need       2017  o read |  |
|  Reading list    9 |  |     Vaswani, Shazeer, Parmar...     arXiv  86%   |  |
|                   |  | [ ] BERT: Pre-training of Deep...  2019  o skim |  |
|                   |  |     Devlin, Chang, Lee...           ACL    78%!  |  |
| TAGS              |  | [ ] Estimating the Reproducibility 2015  o new  |  |
|  #theory      (14)|  |     Open Science Collaboration      Science  --  |  |
|  #nlp         (22)|  +------------------------------------------------+  |
|  #to-read     (31)|  128 papers - 3 importing - 2 need attention         |
+-------------------+------------------------------------------------------+
```

- Row: checkbox, title (one line, ellipsis), authors (one line), year, venue, reading-status dot, coverage badge or `--`.
- Coverage `< 80%` shows amber with `!`; clicking opens the coverage panel.
- Selected row: below 1100 px the project and collection sidebar becomes a `Projects and filters` disclosure (from 1280 px it sits beside the list as a column); below 900 px the rows are stacked cards (title, status, actions) instead of seven columns. The metadata inspector is the third column at >= 1800 px; otherwise it sits under the list at its 640 px reading width with its own scroll. Inspector: metadata, abstract, tags, reading status, actions (Open, Generate brief, Export citation, Delete).
- Opening the inspector: `Edit` on a row selects the paper, scrolls the inspector into view and focuses it, because below 1800 px it sits under a tall table where selecting alone looked like nothing happened. `j`/`k` and a row click only select; they never move the page. `Edit` on the selected row (`Editing`) closes the inspector again, and so does the panel's `✕` (labelled "Close the inspector") or `Escape` while no dialog is open and no field has the focus; `Escape` from inside the panel returns the focus to the list. An unsaved metadata edit or half-typed tag is kept per paper, so selecting away and back restores it; a saved edit, a merge or a newer version from the reader drops the draft instead of writing it over the newer data.
- Delete is in the inspector only. It opens an inline confirmation: “Delete “<title>”? Its notes and briefs stay; the PDF stays on disk.” Cancel keeps the paper; confirming soft-deletes it, clears the selection, drops the row and its counts, and shows a notice naming the paper. A failure stays inline in the inspector.
- Sorting: Added, Title, Year, Last read. Filters combine: status, tag, has PDF, metadata incomplete.
- Bulk actions on selection: tag, set status, export, delete.
- Virtual rows: only the visible slice plus five rows on each side is mounted, and the stored offset changes only when that window moves, so a 2,000-row library scrolls without re-rendering the mounted rows per scroll pixel.
- Keyboard: `j` and `k` move the selection and DOM focus together; `Enter` (or `o`) opens the focused row and `x` checks it for a bulk action, falling back to the selection when the focus is outside the rows, so the list still answers to `Enter` after `Escape` or the ✕ clears the selection while the first row holds the tab stop. Exactly one `<tr>` is in the tab order - the selected row, or the first row while nothing is selected - and only that row's four controls (checkbox, title link, `Edit`, project action) are tabbable; every control in every other row has `tabindex="-1"`. The row itself carries the row-wide focus ring, so the table exposes five list stops (the row and its four controls) rather than every control of every row. When a move scrolls the virtual window, focus lands on the row as soon as it mounts. `Enter` stays with a focused control - it follows the title link and activates `Edit` - while `o` is deliberately inert there, so neither also opens the reader.
- Add by DOI / arXiv: the form sits in the toolbar with a "Project to add the paper to" select. It starts on the active project and follows active-project switches; an explicit choice holds until the next switch, and `No project` is the first, explicit way to leave the paper unfiled. A successful import says `Imported “<title>” into “<project>”.`; with `No project` it says `Imported “<title>”.`. If the paper imports but cannot join the project, the paper stays in the library and the form's problem line names the failure and the row's project action as the next step.
- Duplicate dialog: when the Add by DOI / arXiv form hits a paper already in the library, the dialog keeps the form's project and offers `Add to <project>` beside Open (and beside Link file for a same-DOI paper), so one paper can join several projects in one click; adding twice reports `Already in <project>.` and never creates a second membership. The "Find duplicates" scan passes no project and shows no such action. `Find duplicates` groups the live library by identical file bytes first and then by a shared DOI; a browser has no byte store, so its scan groups the session library by DOI only, the same rule the Add by DOI form uses.
- Reading-status chip: `Any status` (rather than `All`) so it does not read as `All papers` or `All projects`; its value is unchanged.

### 3.1 Project switcher

Projects scope the library, notes, board and search without splitting the data; a paper can be in several projects. Implemented in M7: the switcher, membership writes, scoping and `projects.activeId` persistence are live, and the behaviour below is shipped, not a v2 sketch.

- Placement: the project list at the top of the library rail, and the same projects as a global chip in the top bar that shows the active project on every screen. The rail is the full list — `All projects` plus one row per project carrying its paper count and rename/archive icons, and a `+ New project` row; the chip opens the same projects as a menu.
- Default and scope: "All projects" is the initial state and shows everything. Choosing a project scopes the library list (member papers only), the notes list, the board canvas and search. Unfiled notes and unfiled board nodes stay visible in every project, and an unfiled note matches search in every project.
- Persistence: the active project id is stored in settings as `projects.activeId` and restored on launch; an archived or missing project falls back to "All projects" with a one-line notice.
- Keyboard: the chip is a button with `aria-haspopup="listbox"`; arrow keys move in the menu, `Enter` selects, `Esc` closes and returns focus. Inside an inline new-project or rename form `Esc` cancels the form (and leaves the menu open); a second press closes the menu. The rail rows are buttons in the tab order (nav, then the project rows and their icons). Both announce the change in a live region ("Project: Thesis, 34 papers").
- Search: results are scoped to the active project; the results header carries an "All projects" toggle that widens the same query without switching the active project.
- Briefs: unaffected. A brief hangs off a source and its content hash, so switching projects never regenerates or re-prices one; the same brief shows in every project the paper belongs to.
- Row action: a library row reads `Add to project` while All projects is shown and `Add to another project` while a project scopes the table, because the paper is already in that project; both open the same menu of every project with its count.
- Empty state: `No papers in “<name>” yet.` with `Import` (opens the dialog with this project preselected) and a hint that papers can also be added from another project: switch to All projects and use a row's `Add to another project`.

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
|   scanned.pdf          likely scanned - no text layer         |
+--------------------------------------------------------------+
```

Drop feedback is explicit: a drop with no PDFs reports "Only PDF files can be imported; N dropped items were skipped." A drop on the Library page that holds no PDF at all never opens the dialog; the same sentence appears in the page's notice line instead. A drop that holds PDFs plus other items opens the dialog with the PDFs queued and the same sentence in its issue list. If drag-and-drop registration fails, the dialog says "Drag and drop could not start on this system — use Browse… instead." Paths are checked for an absolute-path prefix, a `.pdf` extension, and the 200 MB cap only, so a non-ASCII path such as `wickström.pdf` imports normally.

Import states per item: `queued`, `copying`, `hashing`, `metadata`, `extracting` (with page progress), `indexing`, `done`, `duplicate` (with Open existing), `needs_attention` (encrypted/scanned/corrupt), `failed` (retry). Rows never disappear on failure; they stay with an action. A successful import whose text layer is thin carries the warning chip `likely scanned - no text layer`, never a failure: the row is `done`, opens normally, and the reader offers to recognise the pages (section 5.5). A document over 800 pages carries `large document - over 800 pages, extraction may take longer` instead.

## 5. Reader

Three panes, resizable, widths persisted per window size. Minimum window 640x480. The rail keeps its labels at 1100 px and up, becomes a glyph strip below that, and can be collapsed entirely with a persisted toggle; the brief and notes sit inline at 900 px and up and float over the document below it. When both auxiliary panes are open they keep their columns while the rail, both panes, their resize handles and the document's minimum measure fit the measured body; otherwise only the pane just opened stays open. That limit is computed from the body width, not a fixed window size. The document keeps a 420 px measure in `full`/`compact`, 320 px in `narrow` and 300 px in `tight`.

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

`/reader` without a paper is the chooser. It lists only the active project's papers and names the scope under the heading; the `Project` select switches between a project and `All papers`, and the top bar and rail follow the same switch. `Import…` opens the import dialog with the active project preselected, and `Add from library…` lists papers that are already in the library but not in the project yet, each with one `Add`. A paper joins the project on import or on Add, and the scoped list refreshes in place; with no project active the add action is disabled and says "Choose a project first."

### 5.1 Rail

- The rail resizes between 180 and 420 px (220 px by default) with a drag handle, and its head carries a collapse toggle that persists across reloads; below 1100 px it shows as a 48 px glyph strip.
- The section list and the annotation inspector share the rail through a horizontal drag handle; the split is remembered under `researchSpace.reader.railSplit.v2`, moves in 16 px Arrow Up/Down steps, and clamps so neither pane falls under its floor when the window shrinks. The value is the inspector's height, so moving the handle down shrinks the inspector and grows the section list; the fresh inspector opens at 340 px.
- Sections tree from detection, indented by level; current section highlighted from scroll position.
- Toggle between Sections and Annotations; annotations listed by page with colour dot and first words. The rows are derived from the open paper's id, so switching papers empties the list and the overlay at once instead of showing the previous paper's highlights until the next read resolves.
- Clicking a section scrolls the PDF to its start; clicking an annotation jumps to its rects. Clicking a highlight on the page selects it and reveals the inspector that owns the selection: the rail expands when it was collapsed, and in the glyph/compact modes the annotations flyout opens (yielding the brief slot exactly as its toolbar toggle does), so a page click never selects into nothing.
- Footer: "N pages - M annotations - Reading: skimming" with a status menu. When the backlink read fails, the footer says "References unavailable." with a `Retry` action that repeats the read for the same paper; the rest of the rail stays usable.

### 5.2 Brief pane

- The brief is closed by default on a fresh window below 900 px; its toggle exists at every width, and the pane is an inline column at 900 px and up while it floats over the document below that. It resizes between 280 and 720 px (340 px by default), so a results or methods claim can be read wide.
- Header: the pane title with exactly one model label at its right, ellipsised in a narrow pane with the full provenance as its `title`. No second panel repeats the provider.
- Header model chip reads "Local, <model>" when the brief came from Local (Ollama); hosted briefs keep their provider and model label.
- Provenance is one inline row, never a box: `Generated with <provider>, <model>` followed by a ghost action `Run with <provider>, <model>` when the shown brief is stale, or the ghost `Regenerate brief` alone when it is current, because the header already names the model. A narrow pane wraps it; it never becomes a paragraph block with its own button row. The row keeps `aria-label="Brief provenance"` and announces staleness with `role="status"`.
- Local privacy: under the chip, one line says "Runs on this machine via Ollama; no text leaves this computer." The first-generation acknowledgement is not required for Mock or Local.
- First hosted generation asks once: the Generate action inserts a consent panel above the brief's existing content with "Send text and generate" and Cancel. Opening it scrolls it into view and moves focus onto the panel (its line is the panel's label, so a screen reader reads the question on arrival), and a live status announces that consent is required before the paper's text is sent. Consenting remembers the provider in `localStorage`; Cancel returns to the brief without sending anything.
- Paper details: when the paper's title, authors or year changed in the library after the brief was written, one neutral line says "Paper details changed since this brief was written. Regenerate to update it." It offers no button of its own; the provenance row's `Regenerate brief` is the fix. A brief stored before the fingerprint existed, or a paper with no library row, shows no notice.
- A brief restored from older text or a former prompt family is still shown, never replaced by an empty pane. One neutral line says "This brief was written by an older version or from earlier text. Regenerate to update it." Its claims, anchors and coverage stay readable, the per-section `Regenerate` buttons in the coverage breakdown are disabled with that reason as their title, and the provenance row's `Regenerate brief` is the only update; a section regenerated now is never merged into the old record.
- Local generation runs one section at a time, so it can take a little longer and a weak section is skipped rather than failing the whole brief; the progress line still shows the phase and elapsed time. Hosted providers keep the single call.
- One muted usage line under the header: tokens, attempts and an estimated cost for this brief, not a running total. It reads `~$0.018` for a listed hosted model, `free (local)` for Mock and Local (Ollama), `included in subscription` for OpenCode Go, and `price not listed` for a model without one. Hovering the estimate gives its basis: the stored usage times the model's list price per 1M input/output tokens.
- The summary block and the claim lists share the pane through a horizontal drag handle. The summary keeps its own scroll and its natural height until the first drag; the split is remembered under `researchSpace.reader.briefHeadSplit.v1`, Arrow Down grows the summary by 16 px and Arrow Up shrinks it, and both regions keep a floor when the window shrinks. The offline stub brief uses the same handle above its claims list, alongside its existing claims/grounding split.
- At-a-glance block, above the TL;DR (landing with `brief@4`): the `overview` as one or two plain lines (study type as a text label such as `Empirical study`, contribution, and the research question when the brief carries one), the headline result as one claim row with its grounding badge, and up to eight tag chips. It appears only when the brief carries these fields; a `brief@3` brief shows the TL;DR straight after the meta line.
- Tag chips are links to the library filtered to that tag, with visible focus. Following one opens the library filtered to that tag and names the filter in the library header, with the same clear action as any other library filter; the chip itself stays in the brief. A term tag is copied from the title or abstract, so the filter and the paper's own wording agree; a study-type tag mirrors the `overview`. Next to the chips, the pane offers one click, `Add to library tags`, to add all of them to this paper's library tags as the same grounded terms; duplicates are ignored case-insensitively, the 50-tag cap is respected, and the outcome is reported inline below the chips (how many were added, that they are already present, or that the cap blocked it). The action is absent for a detached PDF, which has no library row to tag.
- Kind filter above the claim lists (landing with `brief@4`): a segmented control `All / Results / Methods / Claims / Limits` with a count per kind. It filters claim rows inside the brief only; a section left with no matching claim keeps its heading and summary, collapsed to one line, and the document pane is untouched. The choice lasts for the session. A filter with no matches says "No results in this brief." and keeps the control in place.
- TL;DR in 2-3 lines; section summaries grouped by section; claims under each summary as a vertical list.
- In the offline stub brief, the claims list and the Grounding block share the pane through a horizontal drag handle below the summary split, each with its own scroll: the split is remembered under `researchSpace.reader.briefSplit.v1`, and dragging down grows the claims list as the divider follows the pointer (Arrow Down shrinks the grounding block by 16 px and Arrow Up grows it).
- Truncation and skipped sections: when the input cap cut a section, or a section was skipped after failed attempts, the pane names it in neutral copy under the coverage badge (no warning colour). Beneath the notices, the same area offers one secondary action, `Brief section by section (N calls)`: one prompt per section plus the synthesis call, with N the call count it will spend. It is an offer, never automatic; the current brief stays until it is chosen.
- Claim row: kind glyph (text label, not colour alone: `METHOD`, `RESULT`, `CLAIM`, `LIMIT`), claim text, quote count. Claims with unresolved quotes render with a dashed left border and "quote not found" label.
- Terms and open questions collapse at the bottom.
- If no brief: empty state with model selector, estimated cost, and one button. If brief failed: error code, message, "Try again", "Switch model".
- Either state offers a secondary "Use local model instead" button, only when the failure is `E_LLM_AUTH` (no key or a rejected key), with the hint "Runs on this machine. If it is not set up yet, Settings opens the setup." It saves the provider as Local (Ollama) with the default model and keeps the monthly budget; if the local service already has the model it generates at once, otherwise it opens Settings → Providers at the Local setup card. It is an explicit switch, never an automatic fallback, and no other error code offers it.
- Monthly budget: before Generate, Regenerate, Regenerate section and Run with provider, a nonzero budget is checked against this month's stored usage. When estimated spend has reached the budget, the brief pane shows `E_LLM_BUDGET` with "Monthly budget reached ($X of $Y). Raise it in Settings, or wait until next month." A section regeneration reports the same sentence above the retained brief. A zero budget means no limit; browser mode has no stored usage and skips the check. If the usage read itself fails, the pane says the spend could not be read and points at Settings rather than generating blind.
- Settings → Providers shows, under the monthly budget field, "This month: $X across N calls" from the same usage read, plus a note when a model has no list price (its tokens count as zero). The read happens once per session; in a browser the line says this month's spend is not available there.

### 5.3 Document pane

- Continuous vertical scroll, pages stacked with a 12 px gap. Only the visible pages plus one on each side keep a canvas; the others hold their slot with a page number. The offset the window derives from changes only when the window or the page indicator moves, and a zoom re-reads the offset under the fixed viewport, so a long paper scrolls and zooms without re-rendering the mounted pages.
- Toolbar: page indicator, zoom out/in, Fit width, Fit page, rotate (view only), search in document (`Ctrl+F` local), annotation colour.
- Text layer enabled for selection; selection opens a small toolbar: Highlight (4 colours), Note, Cite passage and Close. A selection may cross pages: it is reported once, from the page it started on, and that page is only the resolver's ranking hint, so a quote spanning a page break still anchors - or fails with the resolver's own message, never silently. The release may land between pages or on the scrollbar and still reports. Cite passage saves the selected quote into a new or existing note and stores its anchor, so the note's Jump to passage returns to the same sentence.
- The selection toolbar is dismissed by Close, `Esc`, a pointer press outside it, a document scroll (wheel, scrollbar, page or zoom keys, a window resize) or a selection that collapses; Close and `Esc` also clear the native selection so no highlight stays painted. A press, key or focus change inside the toolbar, its note composer or its cite controls does not close it, because taking focus in those inputs can collapse the selection. While a selection is up, `Tab` from the document moves focus to the toolbar's first action without touching the native selection, so the quote it acts on stays painted; `Shift+Tab` retreats normally, a field keeps its own `Tab`, and a dialog or the toolbar itself owns its keys.
- Cite passage offers the eight most recent notes of the active project plus "New note", an optional locator ("p. 12"), inline failures and a busy state. A locally picked file, a paper with no library row, or no active project explains why it cannot cite instead of creating an unattached row. The confirmation names the note and links to it with Open note.
- Annotation overlay: translucent rects, 30% opacity in the colour's own hue; hover raises the outline and shows the comment; click selects and shows the inspector popover. The paint is not the pointer target: every rect is `pointer-events: none`, so a drag that starts on a highlight still selects the text under it, and the page hit-tests the click point against the rects. Where highlights overlap, a click picks the topmost one and repeated clicks cycle down the stack (wrapping at the bottom), so a buried colour is always reachable. The first rect of each annotation stays a Tab stop with the `Highlight, page 4: "quote..."` name and enters/space activation, so keyboard access and the hover outline survive without pointer capture. User highlights paint above the evidence outline, and find marks paint above both, so a user colour is never hidden by a claim highlight.
- Evidence highlight (a claim's quoted sentence or a cited passage): a thin accent outline over an 8% accent wash, deliberately not a fill so it cannot be mistaken for the user's yellow highlight. The colour is the accent, never one of the four annotation colours.
- Page thumbnails toggle in the toolbar; hidden by default.

### 5.4 Notes margin

- Toolbar toggle `Notes` (`aria-expanded`) opens a margin on the right that resizes between 260 and 560 px (300 px by default) with its own handle; it starts closed and the choice is remembered for the session. Below 900 px the margin overlays the document instead of shrinking it.
- The margin lists the notes whose Markdown cites the open paper (`[@citeKey]`), newest first, with the title (or "Untitled note") and the first meaningful body line. The count reads "N on this paper".
- The composer requires a body; a title alone is not saved. A saved note is an ordinary note filed under the active project, and the panel appends the paper's `[@citeKey]` when the body does not already cite it, so the note is backlinked here and appears on the Notes screen. A link with no library row saves the note unlinked and says so; it never borrows the sample paper's cite key, nor the previous paper's key while the next paper's library lookup is still in flight.
- Composer text is kept as a draft for that paper (`researchSpace.readerComposerDraft.<sourceId>` in `localStorage`), so closing the margin, switching papers, reloading or restarting restores it when the margin reopens for that paper, and another paper never shows it. `Discard` clears the draft and the fields; a draft left untouched for 30 days is dropped. A save in flight only clears the fields when they still hold the text it sent, so typing during the save keeps the newer text and its draft.
- Clicking a row expands an inline editor with the same 800 ms autosave as the Notes screen, `Ctrl+Enter` to save now, and `Esc` or Close to flush and collapse. Leaving the panel or opening another paper flushes the latest edit; a failed save keeps the editor open with Retry. Every edit is also kept as a draft for that note (`researchSpace.readerNoteDraft.<noteId>`), so if the save fails while the editor unmounts — closing the margin, Escape, the toolbar toggle or a paper switch — the text is not lost: reopening that note restores the draft, its row carries an "Unsaved draft" label, the editor says the draft was restored, and the save is retried (a matching draft is dropped after a successful save, and one untouched for 30 days expires).
- The margin's Close button and Escape return focus to the toolbar's `Notes` toggle, which stays mounted, so closing the pane never drops the keyboard position to `<body>`.
- Loading, empty ("No notes on this paper yet") and failed states stay inside the margin; the failed state offers Retry, and the rest of the reader remains usable.
- A passage cited from the document pane reaches this paper's notes through the note that carries its marker, and the note's Cited passages row jumps back to the anchored passage. The margin count refreshes after a save.

### 5.5 Recognising text

A paper whose pages carry little or no text is still readable; it is only search, anchors and briefs that need text. The brief pane says so and offers the fix, and nothing is recognised until the user asks.

- Warning: `E_PDF_NO_TEXT` with the counts, "Likely scanned: this PDF has N characters over M pages, under the 100 characters per page this build needs." and the hint "Search, anchors and briefs need a text layer. Recognise text to add one from the page images." One primary action, `Recognise text`. The document keeps rendering and scrolling throughout.
- Disabled reason: the action is disabled when the page images are not held for the file ("The page images are unavailable for this file.") or when every page already has text ("Every page already has a text layer."). The reason is written under the button and repeated as its tooltip, never a silent disabled state.
- Running: the action becomes `Cancel`, a progress bar shows the page fraction, and a status line reads "Recognising page N of T". Pages run one at a time, so Cancel takes effect at the next page boundary: the page in progress finishes and its result is discarded.
- Done: the warning is replaced by the provenance note "Text recognised from page images on N of M pages. Digital pages keep their own text layer." No thin page is left, so the action and the warning both disappear; the recognised pages keep their own selectable text layer and become citable like any other.
- Cancelled: "Text recognition cancelled after N of T pages", or "Text recognition cancelled" before the first page. Nothing is applied, the previous text stays, and the warning and action return.
- Failed: "Text recognition failed on page N: <sentence>" with `Try again`. A cache write that fails after a successful run adds "The extraction could not be cached; it will be recomputed next time." and the recognised text stays for this session.
- Brief stale: when a ready brief predates the new text, one neutral line says "The text changed after recognition, so the saved brief may need regenerating." The brief is not regenerated on its own. Existing highlights are re-anchored after recognition: on and after the changed pages, each stored quote is re-found against the new text and moved with it, and any that cannot be found are flagged in the annotations list for "Locate manually" rather than moved silently (`docs/ARCHITECTURE.md` section 5.1).
- Keyboard and announcements: the action is an ordinary tab stop with visible focus; every state change is announced through the status line, so start, page progress, completion, cancellation and failure reach a screen reader without polling the bar.

## 6. Claim row

Each claim is a button that shows the claim text with its quote superscripts, the kind badge and the grounding badge. The quote is shown inline in the row; there is no hover or focus popover, and clicking the row jumps to the passage (section 7).

```
+--------------------------------------------------------+
| [3] We employ a multi-head attention mechanism...      |
|     [1]  result   exact                                |
+--------------------------------------------------------+
```

Contents: claim text with one superscript per quote (the quote's page sits in the superscript's tooltip: `Quote 1, p. 4` or `Quote 2, not found`), the kind badge, and the grounding badge (`exact` / `fuzzy` / `not found`). The quote text is exposed through `aria-describedby` on the button, so screen readers get it without relying on the tooltip.

Behaviour: the row is a button, reachable with `Tab` and activated with `Enter` or `Space`; the active claim carries `aria-pressed` and the `claim--active` style. Hovering or focusing the row has no side effect: a claim is highlighted only when the reader activates it, and activating the active claim again clears its highlight without moving the document.

## 7. Click-to-jump

Highlighting is on demand: nothing is highlighted on load, after a brief is restored or generated, or after a section regeneration. A claim becomes active only when the reader clicks its row or presses `j`/`k`; `j` with nothing active starts at the first claim and `k` at the last, and `Enter` does nothing while no claim is active.

1. Save the current scroll offset and the claim id, so the jump can be undone.
2. Set zoom to Fit width (if already wider than fit, keep the user's zoom; if narrower, increase to fit).
3. Paint every anchor and every rectangle of the claim; scroll so the union of the first anchor's rectangles is centred, clamped to page bounds. A claim that spans pages highlights all of them but centres on one, so the view never lands between two distant passages.
4. Draw the evidence outline with a 1.2 s pulse, then settle to the normal outline style. The pulse spans are removed when it ends, so nothing is left pulsing or emphasised under reduced motion.
5. Announce "Claim 3, page 4" in the live region.
6. Show a "Back to brief" control in the document pane, with `Dismiss highlight` beside it. Back to brief restores the saved offset, reopens the brief when it was closed, and focuses its heading; Dismiss clears the highlight where it is. Both are ordinary keyboard-reachable buttons.

Clearing the highlight, without moving the document: activate the same claim again, press `Esc`, close the brief pane, make a new text selection, or create or select an annotation. `Esc` is the exception to "without moving": while the saved jump is still valid it restores the saved offset along with clearing, and returns focus to the claim row. The saved offset is dropped as soon as the user scrolls the document (wheel, scrollbar, arrow keys), starts a selection, selects an annotation, or closes the pane, so a later `Esc` never scrolls unexpectedly.

Below 900 px the brief floats over the document, so a claim jump closes it to reveal the target; Back to brief (or `b`) reopens it. Above that width the inline column stays open beside the passage.

Reduced motion: no pulse; a static 2 px outline appears for 1.2 s instead, then is removed. Jump duration is instant (`scrollTo` without smooth) when reduced motion is on.

Anchored passage (`?focus=<refId>`): when the ref carries an anchor, the same rules apply. Fit width is used only when the current zoom is below it; the union of the passage's rectangles is centred and pulsed, the page announces "Opened the cited passage on page N", and no pending notice is shown. "Opening the cited passage…" covers the load. The cited highlight is dismissed by the same actions, and dismissing it removes the `focus` query parameter with `replace`, so the note's `Jump to passage` link still returns to it. Activating a claim replaces the cited highlight while it is up: the newer explicit request wins. A ref saved without selected text has `anchor === null` and shows the pending notice instead of a jump; a member-style `Jump to passage` link in the note editor uses this route.

## 8. Annotations

- Selection toolbar appears within 120 px of the selection, above it when space allows.
- Highlight creates an `annotation` plus an `anchor` row; note annotations open a small composer with Markdown body.
- Cite passage creates or appends to a note, writes the `note_refs` row and gives the ref one `anchor` at `quote_index = 0`; re-citing the same passage replaces that anchor instead of adding a second. A ref saved without a selection has no anchor and says "No anchor yet" in the note editor.
- Annotation inspector: colour swatches, comment editor, "Cite in note", "Delete". Deleting is immediate with a 5 s undo toast. The comment autosaves 800 ms after typing and flushes when another annotation is selected, the rail closes or the window closes; a draft is tied to the annotation id, so it is never written onto another row, and Delete cancels it so a deleted annotation never comes back.
- Annotations are keyboard reachable from the rail; each is a button labelled `Highlight, page 4: "quote..."`, wrapped in a list item so the inspector stays a real list rather than a button wearing a listitem role.
- `Esc` with a selected annotation clears the selection (and so the page outline and editor) before it closes the annotations flyout; the reader's Escape order is find, shortcut sheet, selection toolbar, selected annotation, flyout, evidence highlight, then the panes. Closing the flyout with `Esc` returns focus to the toolbar's `Annotations` toggle, just as the notes margin returns focus to `Notes`.
- In the offline stub article there is no page geometry, so an annotation paints as a sentence mark in its own colour: every sentence the stored char range overlaps, with a seeded row's missing offsets recovered from its quote through the same index the cite flow uses. A quote the index cannot find paints nothing rather than guessing. Selecting text clears the evidence highlight, so a new colour never leaves a claim's outline behind it.
- Switching papers dismisses the selection toolbar and its cite flow, clears any selection error, and settles an open undo toast: a pending delete is committed against the paper it was made on, so Undo can never restore a row into the next paper's list.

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
- An unsaved edit is also kept on this device under `researchSpace.noteDraft.<id>` in `localStorage`, so a crash, a reload or a window close offers it back as "Restore draft?" on the next open. The draft records the saved version it was based on; if that version changed (another window, a restore) or the draft is over a week old, it is dropped rather than offered, so an old draft never overwrites newer saved text.
- Closing or reloading the window flushes the pending debounced write immediately instead of waiting for the 800 ms timer: note edits and the board layout register with one flush registry (`src/services/pendingSaves.ts`). The desktop waits at most 2.5 s for the writes, then the window closes regardless; a save that failed is reported on the next open instead of trapping the user.
- At 900 px and above the note list is a column. Below 900 it is a drawer opened by `Notes list`: it starts closed, closes on `Esc` or when a note is chosen, and leaves the editor at least 320 px so `Cite` and the save state stay reachable.
- `Ctrl+Shift+C` or the `Cite` button opens the citation picker: search library, choose paper, optionally choose an annotation/claim quote, insert `[@key]` or `[@key, p. 4]`. The passage is stored in `note_refs`. The picker closes on `Esc` from anywhere inside it, on its `Close` button, or on a pointer press outside it; closing returns focus to the editor at the remembered caret.
- References section is generated at the bottom of the note from cited keys; it is not editable text.
- Backlinks panel lists papers and passages referencing this note; "Open" jumps to the anchored PDF passage.
- A note opened by `?note=` from search or a reader rail opens even when it is filed in another project than the active one: the editor shows it with a `Filed in “<project>”.` notice and a `Switch to “<project>”` action, which changes the active project and reloads the list there. An archived owner is named as archived and offers no switch. The notice can be dismissed; opening or creating a note in the active project clears it. Creating a note, deleting the open note (the URL moves to the next row, or clears when none is left) and undoing a delete all write `?note=` with a history replace, so a reload lands on the same editor.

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

Empty query lists the last eight submitted queries, most recent first, deduped case-insensitively and remembered under `researchSpace.search.recent.v1`; each is a link back to that search, above four suggested tags (routing, transformers, retrieval, attention), with `Clear` beside the heading. No results: "No matches for X. Search inside PDF text requires extraction to be complete."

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
- The first fit and the `Fit` button keep a legible zoom floor (`0.65`, `BOARD_FIT_MIN_ZOOM`): a short window shows fewer, readable cards and the rest is a pan away, instead of the whole board shrunk to label slivers. Wheel zoom still goes down to `0.25` when the user asks for it. Cards keep a 180 px layout width floor and their title stays clamped to two lines at every zoom.
- The `Add` popover and the relation menu open inside the window at every supported height: each measures the room above and below its trigger, opens upward when that side is roomier, and scrolls its own overflow inside `min(320px, 100dvh - 140px)`.
- Node click selects; double-click opens the paper or note; `Enter` opens the selected node. Node drag is local until drop, then one debounced update.
- A paper card reads as a small content-sized record: kicker, a title of at most two lines, a two-line summary of the abstract (absent when the paper has none), first author and year, then a quiet gray origin line. A title-only card is compact; the summary and origin line grow the card instead of leaving an empty band. After a rename the origin line reads `was: <previous title>`; otherwise it carries the paper's URL, or `doi:<doi>` when only a DOI is known.
- `Rename` on a paper or group card swaps the title for an inline field: Enter or blur saves, Escape cancels, and clearing the field returns the live library title (the stored rename is emptied, not defaulted).
- Edge creation: drag from a node handle to another node; choose relation in a small menu. Edge label editable inline.
- Groups are resizable frames; dragging a group moves its children. Dropping a card inside a group frame joins it; the frame tints and outlines while a dragged card is over it, and dropping outside every group leaves the group. The group foot's `Add cards…` opens a searchable picker and is the keyboard path to the same membership. A member card shows `In “<group>”` with `Remove from group` to reverse it. The frame reads `N cards`, or `N hidden` while collapsed.
- Deleted papers render as a placeholder node until removed, so the board never silently loses layout.
- Text cards save the typed body on a 500 ms debounce, on blur, when leaving the board and on window close; Escape reverts the draft.

## 12. Settings and providers

Status: `SettingsPage.tsx` implements the strip as four tabs in this order — `Providers`, `Storage`, `Privacy`, `About` — inside a `role="tablist"` labelled “Settings sections”. Each tab is a `role="tab"` with roving `tabIndex`; ArrowLeft/ArrowRight move (and wrap), Home and End jump, and every visited `role="tabpanel"` stays mounted with the inactive ones hidden, so unsaved edits (a typed model id or API key) survive a tab switch; Storage and Privacy re-read their data when their tab returns. The choice is remembered under `researchSpace.settings.tab.v1` and mirrored into the URL as `#/settings?tab=<id>` (dropped for Providers, the default), so a deep link opens its section. Model choice, the monthly budget and the key forms stay on the Providers section. Models, Reading and Appearance remain planned and are not built; the sketch above still shows all seven tabs for that reason.

```
+--------------------------------------------------------------------------+
| Settings                                                                 |
| [Providers] [Models] [Reading] [Storage] [Appearance] [Privacy] [About]  |
+--------------------------------------------------------------------------+
| Anthropic                                      key: stored  [Replace]    |
|   default: claude-...      200k ctx   $3 / $15 per Mtok                  |
| OpenAI                                         key: missing [Add key]    |
| Google                                         key: missing [Add key]    |
|                                                                          |
| Default model [claude-... v]     Monthly cap [$10.00]  [Test connection] |
| [ ] Send an extra retry when the brief fails schema validation            |
+--------------------------------------------------------------------------+
```

Providers section per provider: key status ("Stored in Windows Credential Manager"), model list with context and price, default model. Missing key shows an inline field with "Save to keychain"; the key is never displayed after save, only "Replace". The model is chosen from a selector of that provider's known model ids, from the same registry the request path uses; the first id is the provider default and is marked `(default)` when the list has more than one. Local (Ollama) lists the models the running server already holds first, labelled `installed`, then the suggested tags labelled with their approximate download size (`qwen3:4b — about 2.5 GB`); choosing a tag that is not installed makes the local card offer its download. A final `Custom model id…` entry reveals a text field, so an id outside the list stays possible (Mock has no such entry). Switching provider preselects that provider's default, so a model id from another provider is never carried over. Under the selector, a billing line states the same basis as the brief: the list price per 1M input/output tokens for a listed hosted model, the subscription line for OpenCode Go, the local line for Mock and Local (Ollama), or "No list price is known for this model." One `Test connection` action covers the configured provider and model rather than each card: it resolves the provider as the brief pipeline does, sends one request capped at 8 output tokens at temperature 0 with a 20 s abort (Mock answers from its fixtures without a request), and reports `Answered in <n> ms.` on success, the mock sentence for Mock, or `<code>: <message>` for a failure; the result clears when the provider or model changes, and a failure offers a retry. `Test connection` is disabled, with a visible hint, while the form's provider, model or base URL differs from the saved settings, because it tests the stored pair; a budget edit alone does not disable it. The form subscribes to the settings store: a top-bar switch made while the form is clean replaces it, and one made while the form has unsaved edits keeps them and shows a `role="status"` line naming the new pair with `Use new settings` (Save keeps the form's edits). A failed key save, key delete or key-status read shows the error with `Retry` that repeats that same action. The same provider-and-model switch is available from the top-bar pill without opening Settings.

**Local (Ollama).** A card, not a key form: Local shows no key fields and no "Save to keychain". It has a model selector (default `qwen3:4b`; the running server's installed models are listed first, and the suggested tags `qwen3:8b`, `gemma3:4b` and `llama3.2:3b` carry their approximate download size) and one "Set up local model" action. Both that action and a model download first open a modal info dialog: it names the two downloads (the runtime, about 180 MB on macOS and about 1.5-1.6 GB on Windows and Linux, once, from GitHub; the model, `<model>`, about its size, once, from the Ollama registry), the free space to have (about 7 GB for a 4B model including working room on Windows and Linux, less on macOS, more for a larger model) and the few minutes it takes, and says the app then starts a private server on this machine. It also says there is no separate Ollama install and no API key, the runtime is not bundled with the installer, paper text never leaves the computer, a cancelled download resumes by starting setup again, and the files live under the app's local data folder and can be removed there. "Start setup" (primary) begins it; "Not now", Cancel and Esc close the dialog and download nothing; focus moves into the dialog and back to the trigger, and it is a `role="dialog"` with `aria-modal="true"`. The install stage's paragraph on the card is one sentence about the one action and that nothing is bundled, because the sizes and caveats now live in the dialog. Setup runs through visible stages: runtime download with byte progress and Cancel, automatic private server start, model pull with progress and Cancel, then Ready with the endpoint, who serves it (your installed Ollama or the app's private one) and the installed models. An Ollama already running on `127.0.0.1:11434` is used as-is, without the runtime download or a server start, and the model pulls into that install's store. A failed step shows one plain sentence and "Try again"; browser mode says local models need the desktop app. A 4B model needs roughly 4-5 GB of RAM, and the first generation waits while the model loads into memory.

Privacy section states, in plain text: "Papers stay on this machine. Briefs send the text of selected sections to the provider you choose; Local (Ollama) keeps the call on this machine. Metadata lookups send DOIs/titles to Crossref and arXiv. No telemetry." First-time local setup downloads the Ollama runtime from GitHub and the selected model from Ollama's registry; neither carries paper text, and afterwards the model runs on this machine. Storage shows data dir, size, backup, restore, purge deleted: the purge deletes the rows and `sources/<id>/` files of papers you deleted and is permanent, as the card states ("Papers you delete leave the library at once; their rows and files stay on disk until you purge them. Purging is permanent."). It lists backups in the app data directory and, below that, accepts an absolute folder path with "List backups there"; each listed backup has its own Restore, which uses the same confirmation, safety copy and result summary as the app-data list. The restore confirmation opens with focus on `Cancel`, closes on `Esc`, and returns focus to the `Restore…` button that opened it; the purge confirmation keeps the same `Esc` and focus-return pattern. After a restore the panel says to restart the app if any screen still shows the old library.

- About lists the app name, its version, the platform and the data folder, all read from `app_info` (browser mode answers from the IPC fixture). While the read runs it says "Reading app details…"; a failure shows the message in a `role="alert"` with "Retry", and a browser failure says "App details need the desktop app." instead of a raw error. It closes with the sentence that papers, briefs and notes stay in that folder with no telemetry, and one line naming the stack: "Tauri 2, React 19, SQLite (bundled, FTS5) and pdf.js." No database schema version is shown: `app_info` exposes none, and the only schema version on the wire today is `backup_restore`'s result.

### 12.1 Splash screen

Startup shows a frameless splash window until the database opens and migrations finish, including the first run, so the first paint is the app's own and startup reads as fast rather than blank.

- Content: the wordmark `researchSpace` with a small `<version>` chip beside it (both kept in step with `tauri.conf.json`), one status line that steps through `Opening database`, `Applying migrations`, `Ready`, and a single progress track that fills as phases pass (15% / 55% / 100%). No controls while it runs; the only interactive state is failure.
- Visuals: a fanned stack of three paper sheets drawn as inline SVG, the front sheet in the accent colour with faint text lines, over a soft radial accent glow and a vertical gradient that lifts the top of `--bg` toward `--panel-2`. A short muted tagline, "Your local-first research library", closes the composition. The window stays opaque and frameless (`decorations: false`); the app's colours come from `src/styles/tokens.css`, while the splash's inline styles mirror the Studio palette because the inline block cannot import the token file, and nothing is fetched. The splash follows the stored theme through a pre-paint inline script that sets `data-theme` before any module loads, so a dark-theme user never sees a light splash or a light first frame; a first launch stays light.
- Motion: the sheets drift slowly and out of step (5.6 s cycle) and the window fades in over ~190 ms. The progress track animates its width over 300 ms.
- Reduced motion: under `prefers-reduced-motion: reduce` the sheet drift, the fade and the status pulse are disabled; the progress track still advances by phase and the status text still updates.
- Behaviour: the frontend emits `app:ready` when startup completes and the splash closes; a 10 s hard cap closes it and reveals the main window regardless; a startup failure keeps the splash up with the error code and an Exit button.
- Handover: the main window stays hidden until it has painted, so the splash closes onto content and never onto a white frame. Readiness is announced after the first route has painted, not when the shell mounts, so a lazy route chunk cannot leave the window empty.
- Status: implemented (M6-10). `SplashPage` renders at `#/splash` in the frameless `splash` window with the paper-stack mark, wordmark, version chip, progress track and phased status line; the `app:ready` handover and the 10 s cap run in `src-tauri/src/lib.rs`, and reduced motion disables the drift, fade and pulse. The stored theme reaches the static splash through a pre-paint inline script in `index.html` (the dark overrides sit beside the light rules), and an e2e stubs the app module out to prove the splash paints dark before any module runs.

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

The reader seeds its chip from the library's stored status (the source overview), not from a per-tab guess, and opening a paper no longer forces it back to `unread`. While the overview is still loading the chip keeps its default, and a manual change made before it arrives wins: the arriving overview never overwrites the status the user just picked for that paper.

## 15. Keyboard map

Only shortcuts wired in this build are listed; the reader's `?` sheet lists the reader-scoped ones.

| Keys | Action |
|---|---|
| `j` / `k` | Next / previous claim in the reader brief; next / previous row in the library |
| `Enter` | Jump to the active claim's quote (reader); open the selected paper (library) |
| `Esc` | Clear the evidence highlight (restoring the saved offset while it is valid); close the shortcut sheet, a dialog or popover; dismiss a selection; close a pane |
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
| Reader | No paper: return to library | Page skeleton, "Extracting page 3 of 15" | PDF parse error code + "Re-import"; a document over 1,000 pages shows `E_PDF_TOO_LARGE`, its page count and the split-or-other-reader guidance |
| Reader chooser | Project with no papers: "No papers in <name> yet." with Import… and Add from library… in the header; no papers at all: "No papers yet. Import one in the Library."; search with no match: "No papers match ..." + Clear search; add panel with nothing left: "No other papers in the library." | Skeleton rows while the scoped list or the add panel loads | One sentence with Retry; a failed Add leaves its row and offers Retry |
| Brief | Model selector, cost estimate, Generate | Streaming text with a subtle caret, coverage "pending" | Error code, retry, switch model, regenerate section |
| Hosted key missing | Provider-issue block with "Use local model instead"; "Add key" stays in Settings | — | Rejected key: the same block and actions, with "Try again" |
| Search | Recent searches, tags | Inline spinner in input, results skeleton | "Search index unavailable." with `Retry` and `Rebuild index`; the rebuild reports "Refreshed N papers; M had no stored text." on the desktop, and "Rebuilding the index needs the desktop app." in a browser |
| Notes | "Write your first note" + create | Autosave indicator | "Could not save" with retry and local draft copy |
| Board | Drop papers here / add from library; title-only cards are compact and a summary or origin line grows them | Imported nodes fade in | Layout load failure: "Start with an empty board" |
| Board group membership | Empty group: "Drop cards here, or use Add cards…"; when every card already belongs: "Every card is already in this group." | Dragging over a frame highlights it; the picker filters as you type | A failed membership write keeps the card on screen and the board's Retry banner appears |
| Board card size | A paper with no summary or origin is a compact title-only card | A summary or origin line grows the card without an empty band | — (title and summary clamp to two lines, so the foot never clips) |
| Board card rename | No stored rename: the live library title shows, with the URL/DOI as the origin line | Enter or blur saves the name; the write joins the board's 250 ms debounce | A failed save keeps the typed name on screen and the notice above the canvas offers Retry |
| Export | Nothing selected: disabled with reason | Progress per format | Per-item errors listed; successful files still written |
| Library, Add by DOI / arXiv | `No project` is the first choice when no project is active; otherwise the select names the active project | "Adding…" with the Add button and the project select disabled | Inline problem line for an invalid, missing, unreachable or desktop-only lookup; a network failure adds Retry; a project filing failure keeps the paper and names the row's project action |
| Duplicate dialog | No project action for the "Find duplicates" scan | Action buttons disabled while one runs | Error code + Retry re-runs the same action (merge, link, or `Add to <project>`) |
| Local runtime download | "Set up local model" opens the info dialog (both downloads, free space to have); "Start setup" begins | "Downloading the runtime", byte progress, Cancel | Fixed sentence for network, checksum or disk failure, "Try again" |
| Local server start | — | "Starting the local server" while it warms up | Fixed sentence, "Try again"; may name a port conflict |
| Local model pull | "Download <model>" opens the same info dialog, then pulls | "Downloading <model>", byte progress, Cancel | Fixed sentence, "Try again"; a cancelled pull restarts from the same action |
| Local model, ready or external | "Ready" line with endpoint, who serves it (your installed Ollama or the app's private one), installed models, "Check again" | — | — |
| Model menu (top bar) | Only Mock: "No API keys yet. Add one, or set up the local model, in Settings." | "Checking what you can use…" | One sentence with "Try again"; a failed switch keeps the menu open with the same retry |
| Route or lazy chunk failure | — | Suspense "Loading…" for the route chunk | The failed route is replaced in place by "This screen could not be shown" with `Reload` and `Go to Library`; the rail, top bar and search stay mounted, and any navigation clears the failed state |

## 17. Design tokens

CSS variables in `src/styles/tokens.css`; both themes are defined, and the shell's rail Theme button switches and stores the choice (`researchSpace.theme` in `localStorage`, default light). An Appearance setting is planned.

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
