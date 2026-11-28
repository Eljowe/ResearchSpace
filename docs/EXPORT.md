# EXPORT

## 1. Principle

CSL-JSON is the pivot. Everything stored, imported, cited, and exported goes through it. No feature stores BibTeX or RIS as truth, and no exporter reads SQLite directly: `sources.csl_json` -> `CslItem[]` -> a pure renderer.

```ts
// src/lib/csl/types.ts (subset of CSL-JSON 1.0.2)
export interface CslName { family?: string; given?: string; literal?: string; suffix?: string }
export interface CslDate { 'date-parts': [[number]?] | [[number, number]?] | [[number, number, number]?] }
export interface CslItem {
  id: string;
  type: string;
  title?: string;
  author?: CslName[];
  editor?: CslName[];
  'container-title'?: string;
  'collection-title'?: string;
  volume?: string | number;
  issue?: string | number;
  page?: string;
  'number-of-pages'?: string;
  issued?: CslDate;
  accessed?: CslDate;
  publisher?: string;
  'publisher-place'?: string;
  DOI?: string;
  URL?: string;
  ISBN?: string;
  ISSN?: string;
  language?: string;
  abstract?: string;
  note?: string;
  event?: { name?: string; 'event-place'?: string };
  [key: string]: unknown;
}
```

`id` in CSL is the internal source id; `cite_key` is passed alongside as `citation-key` when rendering and is the key used in notes. This split avoids changing CSL `id` semantics when a key is regenerated.

The desktop exporter reads the stored `csl_json` verbatim, so DOI, volume, issue, pages, publisher, type, abstract and URL reach the renderer exactly as stored; the dialog's list rows are a lossy display shape and are used only by the browser build.

## 2. Format support

| Format | Engine | Scope |
|---|---|---|
| APA 7 | citation-js + CSL `apa` | Bibliography, in-text citation |
| Chicago author-date | CSL `chicago-author-date` | Bibliography, in-text citation |
| Chicago notes-bibliography | CSL `chicago-note-bibliography` (fallback: author-date) | Bibliography; notes style in note preview only |
| IEEE | CSL `ieee` | Bibliography, numeric citation |
| Vancouver | CSL `vancouver` | Bibliography, numeric citation |
| BibTeX | `@citation-js/plugin-bibtex` | `.bib` file |
| RIS | `@citation-js/plugin-bibtex` RIS support | `.ris` file |
| Markdown notes | Template writer | `.md` + `.bib` |
| CSL-JSON | `JSON.stringify` | Backup/interchange |

Status: citation-js rendering is implemented for the five styles in `src/lib/export/bibliography.ts`; the hand-rolled `apa.ts` stays until M5-04 retires it.

## 3. Field mapping

CSL -> BibTeX and RIS. `citation-js` performs most of this; the table is the contract for tests and for fields we fill or repair ourselves.

| CSL | BibTeX | RIS | Notes |
|---|---|---|---|
| `type` | entry type (below) | `TY` | Unknown -> `@misc` / `GEN` |
| `citation-key` | `@type{key,` | - | We supply; citation-js would generate `AuthorYear` |
| `author[].family/given` | `author = {Family, Given and ...}` | `AU  - Family, Given` | `literal` names pass through |
| `editor` | `editor` | `A2` / `ED` | - |
| `title` | `title = {{...}}` | `TI` | Double braces preserve case |
| `container-title` | `journal` (article), `booktitle` (inproceedings) | `JO` / `T2` | - |
| `volume` | `volume` | `VL` | - |
| `issue` | `number` | `IS` | - |
| `page` | `pages = {12--18}` | `SP` + `EP` | Split on `-` or `--`; single page -> `SP` only |
| `issued.date-parts[0]` | `year` | `PY` | Full date -> `PY  - 2017/06/12` |
| `publisher` | `publisher` | `PB` | - |
| `publisher-place` | `address` | `CY` | - |
| `DOI` | `doi` | `DO` | URL form stripped to bare DOI |
| `URL` | `url` | `UR` | - |
| `accessed` | `urldate` | `Y2` | Only for web sources |
| `ISBN` / `ISSN` | `isbn` / `issn` | `SN` | - |
| `abstract` | `abstract` | `AB` | Optional in `.bib`; off by default |
| `language` | `language` | `LA` | BCP-47 where known |
| `event.name` | `eventtitle` | `CONF` | Conference papers |
| `note` | `note` | `N1` | Free text; kept on import |

CSL type -> BibTeX:

| CSL type | BibTeX | RIS |
|---|---|---|
| `article-journal` | `@article` | `JOUR` |
| `paper-conference` | `@inproceedings` | `CONF` |
| `book` | `@book` | `BOOK` |
| `chapter` | `@incollection` | `CHAP` |
| `thesis` | `@phdthesis` / `@mastersthesis` | `THES` |
| `report` | `@techreport` | `RPRT` |
| `webpage` | `@misc` | `ELEC` |
| `manuscript` | `@unpublished` | `UNPB` |
| `preprint` | `@misc` | `GEN` |
| anything else | `@misc` | `GEN` |

## 4. citation-js usage

```ts
// src/lib/export/csl.ts
import { Cite } from '@citation-js/core';
import '@citation-js/plugin-bibtex';
import '@citation-js/plugin-csl';

export type BibStyle = 'apa' | 'chicago-author-date' | 'chicago-note-bibliography' | 'ieee' | 'vancouver';

export function renderBibliography(items: CslItem[], style: BibStyle): string {
  if (items.length === 0) return '';
  return new Cite(items).format('bibliography', {
    format: 'text',
    template: style,
    lang: 'en-US',
  });
}

export function renderCitation(keys: string[], style: BibStyle, items: CslItem[]): string {
  return new Cite(items).format('citation', {
    format: 'text',
    template: style,
    lang: 'en-US',
    entry: keys,
  });
}
```

Rules:

- Load once at module scope; citation-js registration is global and must not run per call.
- `format: 'text'` in lists and notes; `format: 'html'` only inside the preview iframe, with sanitisation disabled because the input is our own rendered bibliography (still escaped by citation-js).
- Sort bibliography by the style's rules (citation-js does it); for BibTeX, sort keys alphabetically for stable diffs.
- Never mutate `CslItem` objects; clone before adding `citation-key`.
- BibTeX output: `new Cite(items).format('bibtex')`; post-process only line endings and key formatting, never field contents.

## 5. Cite keys

Generated at import/metadata-save time and stored in `sources.cite_key`:

```
base = ascii(lower(family of first author)) + year
       + first significant title word (stopwords removed, max 12 chars)
       e.g. vaswani2017attention, devlin2019bert, ioannidis2005why
no author  -> "anon" + year
no year    -> family + "nd"
non-latin  -> transliterate via a small mapping; fallback "ref" + short id
```

Collision handling:

1. If the key is free among non-deleted sources, use it.
2. Otherwise insert `a`, `b`, ... after the year and before the keyword
   (`vaswani2017aattention`; after `z` comes `aa`). This is the order
   `generate_cite_key` in `src-tauri/src/db/sources.rs` uses.
3. Regeneration is explicit (metadata edit shows the key with a "regenerate" button). Changing a key rewrites `note_refs.cite_key` and the note body's `[@old]` markers in one transaction after confirmation, because a broken citation is worse than an ugly key.
4. Duplicate keys in imported `.bib` are suffixed on import; the import report lists both.

`citeKey(item)` is pure in `src/lib/csl/citeKey.ts`; `uniqueCiteKey(item, taken)`
and `uniqueCiteKeys(items, taken)` apply the same suffix against a set of used
keys. Paths that derive keys without a stored `sources.cite_key` (the browser
library export, note refs and citation picker) use the collection helpers in
repository order, so two papers that would share a base key export as
`okafor2024sparse` and `okafor2024asparse`. Stored keys are authoritative: an
export writes `citation-key` verbatim and never re-derives a desktop key.

## 6. Export scopes

| Scope | Query | Use |
|---|---|---|
| Whole library | all non-deleted sources (`sources_csl_list`, optionally one project) | Backup, moving to another manager |
| Selection | explicit ids | Ad-hoc |
| Cited only | distinct `cite_key` in `note_refs` for chosen notes | Thesis chapter bibliography |
| Note | keys cited in one note, plus that note as Markdown | Draft handoff |

A scope is always resolved from the full live library, not from whatever filter
the library screen is showing. `sources_csl_list` returns one row per live
source (optionally project-scoped) with the stored `csl_json` and `cite_key`, so:

- **Whole library** is every live source, even ones the current status or tag
  filter hides.
- **Selection** is the explicitly selected source ids.
- **Cited from notes** is every key cited by the chosen notes, including a cited
  paper outside the current filter.

The desktop dialog reads those rows once when it opens; a failed read is a typed
strip with Retry and keeps Export disabled. The browser has no database and
still resolves scopes over the in-memory rows the screen passed, so its counts
describe that session's library. In both modes the count shown for a scope is
the number of items the built file contains.

Cited-only is computed from `note_refs`, not by parsing Markdown. A fallback parser scans `[@key]` in note bodies and reports unknown keys as warnings, so hand-typed citations are not silently omitted.

```sql
SELECT DISTINCT s.* FROM note_refs r
JOIN sources s ON s.id = r.source_id
WHERE r.note_id IN (/* selected notes */) AND s.deleted_at IS NULL
ORDER BY s.cite_key;
```

## 7. Notes to Markdown and Pandoc

Export produces a folder or zip:

```
chapter-3.md
chapter-3.bib
```

`chapter-3.md`:

```markdown
---
title: "Chapter 3 - Attention"
exported: 2026-11-21
csl-style: apa
---

The Transformer replaces recurrence with self-attention [@vaswani2017attention].
The claim is supported by the reported BLEU gains [@vaswani2017attention, p. 8].

## References

::: {#refs}
:::
```

The shipped note export writes the `## References` heading plus the rendered list; the `::: {#refs}` div above is the Pandoc-only alternative.

- Citation markers stay as Pandoc-compatible `[@key]`.
- The appended `References` div is optional; when exporting for Pandoc, leave it empty and pass `--citeproc` so the style comes from CSL.
- `chapter-3.bib` contains only cited entries, keys matching `cite_key`.
- Command printed in the export dialog:

```
pandoc chapter-3.md --citeproc --bibliography=chapter-3.bib \
  --csl=apa.csl -o chapter-3.docx
```

- In-app preview renders citations with citation-js and a generated References list, so the user sees the style before exporting.
- Passage-level quotes are exported as blockquotes with a page locator, not as citation metadata: `> "We employ..."\n> -- Vaswani et al., p. 4`.

## 8. File writing

- Desktop: the renderer opens the OS save dialog (`@tauri-apps/plugin-dialog`
  `save`) with the default `<library-slug>-<date>.<ext>` name and the selected
  format's filter. A cancel leaves no file and returns the dialog to its ready
  state.
- The renderer builds the whole document first, then sends it to `export_save`
  with the chosen absolute path. Rust validates the path (absolute, no `..`, an
  existing parent, a file name, an allowed extension), caps the UTF-8 body at
  16 MiB, and writes with the same atomic helper as the store: temp file, fsync,
  rename. A failed write leaves an existing file untouched.
- The save command only accepts `.txt`, `.bib`, `.ris`, `.md` and `.json`
  (case-insensitive): anything else could be planted as a program or script.
  It also refuses reserved Windows device names (`CON.bib`, `NUL.txt`, ...),
  Windows device paths (`\\?\`, `\\.\`; a normal `\\server\share` UNC path is
  fine), and writes into the app data directory, the Windows directory (and
  System32 beneath it), Program Files, or the per-user and shared Startup
  folders. These checks compare the canonical parent case-insensitively, so a
  different spelling or casing does not bypass them. The dialog plugin returns
  simplified (non-verbatim) paths, so a `\\?\` path reaching the command means
  the native dialog was bypassed.
- After a successful save the dialog shows the real path and the shell's byte
  count. A browser has no native write: it keeps the existing download flow and
  says so in the dialog, and `export_save`'s typed fallback reports that saving
  needs the desktop app.
- Names: `<library-slug>-<date>.bib`, `<library-slug>-<date>.ris`, `<note-slug>.md`, `<note-slug>.bib`. Illegal Windows characters replaced; collisions get ` (2)`.
- A manifest line is shown after export: counts, style, skipped items, file paths. "Open folder" action.
- Export never deletes or moves source files.

## 9. Missing metadata

The build exports each item as it stands and reports one count after a cited-only export: cited keys that matched no source (`skipped` in `BuiltExport`, `src/services/export.ts`, shown in the dialog). The per-field warnings in the table below are planned, not implemented. There is no "N items have incomplete metadata" prompt, no link from the export dialog to filter the library by `metadata_incomplete = 1`, and no `export-report.txt` sidecar. `metadata_incomplete` exists on `sources` and the metadata form shows it, so incomplete records are visible in the library and fixable there, not through export.

| Missing | Behaviour | Export (per-field warning planned) |
|---|---|---|
| Title | Falls back to filename at import; flagged incomplete | Exported as-is |
| Authors | `authors_text = ''`, CSL author omitted | citation-js renders "n.a." |
| Year | `year = NULL`, `issued` omitted | `n.d.` in APA/Chicago; BibTeX omits `year` |
| Container | Omitted | `@misc` for journal-like items |
| Pages | Omitted | No `pages`/`SP` |
| DOI | Omitted; no fabricated DOI | No `doi` field |
| Publisher | Omitted | No `publisher` |

## 10. Tests

- Round trip: `BibTeX fixture -> CSL -> BibTeX` preserves author family/given, title case, year, DOI, pages.
- Style snapshots: one 6-item fixture library rendered in all five CSL styles; snapshots reviewed on change.
- Key collisions: three papers with the same first author, year and title word produce `smith2020alpha`, `smith2020aalpha`, `smith2020balpha` in insertion order; stored keys are never re-derived by an export.
- Cited-only: notes citing 2 of 10 papers export 2 entries plus a report of unknown markers.
- Unicode: names with diacritics survive BibTeX (UTF-8, no LaTeX escaping beyond citation-js defaults).
- Empty library: export buttons disabled with a reason; direct call returns `E_EXPORT` with a clear message.
