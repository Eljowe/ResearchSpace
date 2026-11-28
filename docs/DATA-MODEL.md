# DATA-MODEL
SQLite 3 (bundled via rusqlite, FTS5 enabled), WAL mode, `foreign_keys = ON`. All timestamps are ISO-8601 UTC strings. All ids are UUIDv7 strings generated in Rust or TS. This file is normative: migrations must match it, and DDL changes require a migration plus an update here.

## 1. Relationships
```
sources 1--n source_files, sections (self-tree), anchors, annotations, briefs, note_refs
sources 1--n note_refs n--1 notes
board_nodes n--1 sources/notes; board_nodes n--1 board_nodes (parent); board_edges n--1 board_nodes; board_view 1--1 implicit board; jobs n--1 sources
source_fts 1--1 sources; note_fts 1--1 notes
```

Anchors use a polymorphic owner (`owner_kind`, `owner_id`) because the same resolved quote can belong to a brief claim, a note reference, or an annotation. `owner_id` is deliberately not a foreign key; referential cleanup happens in the same transaction that deletes the owner, and purging deleted papers (Settings → Storage) is a user action, not a scheduled job: nothing runs on a schedule in v1.

## 2. DDL
Schema as implemented in `src-tauri/migrations/0001_init.sql` through `0008_brief_provider.sql`. This document describes the result of all applied migrations and remains the source of truth for new DDL; applied files are never edited (section 4), so a change is the next numbered migration.

```sql
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;
CREATE TABLE schema_migrations (
  version    INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
```

### sources
```sql
CREATE TABLE sources (
  id                  TEXT PRIMARY KEY,
  csl_json            TEXT NOT NULL CHECK (json_valid(csl_json)),
  cite_key            TEXT NOT NULL,
  title               TEXT NOT NULL,
  authors_text        TEXT NOT NULL DEFAULT '',
  year                INTEGER,
  container           TEXT,
  doi                 TEXT,
  arxiv_id            TEXT,
  url                 TEXT,
  abstract            TEXT,
  tags_json           TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(tags_json)),
  content_hash        TEXT,
  page_count          INTEGER,
  metadata_incomplete INTEGER NOT NULL DEFAULT 0 CHECK (metadata_incomplete IN (0,1)),
  reading_status      TEXT NOT NULL DEFAULT 'unread'
                        CHECK (reading_status IN ('unread','skimming','read')),
  starred             INTEGER NOT NULL DEFAULT 0 CHECK (starred IN (0,1)),
  added_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_read_at        TEXT,
  deleted_at          TEXT,
  CHECK (json_array_length(tags_json) <= 50)
);
CREATE UNIQUE INDEX ux_sources_doi
  ON sources(doi) WHERE doi IS NOT NULL AND deleted_at IS NULL;
CREATE UNIQUE INDEX ux_sources_cite_key
  ON sources(cite_key) WHERE deleted_at IS NULL;
CREATE INDEX ix_sources_arxiv ON sources(arxiv_id) WHERE arxiv_id IS NOT NULL;
CREATE INDEX ix_sources_added ON sources(added_at DESC);
CREATE INDEX ix_sources_year  ON sources(year);
CREATE INDEX ix_sources_status ON sources(reading_status) WHERE deleted_at IS NULL;
CREATE INDEX ix_sources_content_hash ON sources(content_hash);
```

`csl_json` is authoritative for bibliographic data. `title`, `authors_text`, `year`, `container`, `doi`, `arxiv_id`, `url`, `abstract` are derived columns written by `syncSourceColumns(csl)` in the same transaction; they exist for sorting, filtering, duplicate checks, and FTS. `abstract` and `url` are stored from the CSL record and exposed read-only on `sources_list` for display (the board card's summary and origin line). Never update them without updating `csl_json`. Tags are a JSON array rather than a join table because the target is 300 papers and tag filtering via `json_each` is fast at that size; revisit only if tags become first-class entities. `last_read_at` is nullable ISO-8601 UTC, written when the reader opens the paper (not on scroll) by `source_last_read_set`; null means never read in this library.

### source_files
```sql
CREATE TABLE source_files (
  id          TEXT PRIMARY KEY,
  source_id   TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  role        TEXT NOT NULL DEFAULT 'original'
                CHECK (role IN ('original','supplement','ocr','converted')),
  rel_path    TEXT NOT NULL,                 -- sources/<source_id>/original.pdf
  sha256      TEXT NOT NULL,
  bytes       INTEGER NOT NULL CHECK (bytes > 0),
  mime        TEXT NOT NULL DEFAULT 'application/pdf',
  page_count  INTEGER,
  imported_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (source_id, role)
);
CREATE UNIQUE INDEX ux_source_files_hash ON source_files(sha256);
CREATE INDEX ix_source_files_source ON source_files(source_id);
```

A duplicate hash violates `ux_source_files_hash`; the import flow catches it and offers open/merge. `rel_path` is relative to the app data dir and is validated on read.

### extraction cache

`sources/<id>/text.json` and `sources/<id>/layout.json` are one cache entry: files beside the PDF, not tables and not `source_files` rows. Each is an envelope `{ "extractHash", "extractorVersion", "payload" }`; `text.json`'s payload is `docText`, the per-page ranges and warnings, and `layout.json`'s is the page boxes and one item per line. The key is `sha256(extractorVersion + "\0" + sources.content_hash)`, computed in Rust (`src-tauri/src/store/extraction.rs`); `layout.json` is written first and `text.json` last, so `text.json` is the commit marker, and a lookup that finds a missing, stale, malformed or over-cap half is a whole miss.

Each page range carries `origin: 'text' | 'ocr'`; absent means `text`. `text` is pdf.js's own text layer, `ocr` a page recognised from its image. OCR produces text and layout in the same shape, not a new PDF: `source_files.role = 'ocr'` and `'converted'` exist in the CHECK and stay unused, and `sources.content_hash` remains the original PDF's SHA-256, never a hash of the recognised text.

The key includes `extractorVersion` because ordering and assembly are part of the result: a recognised page replaces its slice, digital pages shift, and `docText` changes with them. A change to `src/lib/ocr/{order,assemble,merge}.ts` (the `OCR_PIPELINE_VERSION` part) or to the pdf.js extractor must invalidate every entry rather than serve text assembled by another pipeline.

### sections
```sql
CREATE TABLE sections (
  id         TEXT PRIMARY KEY,
  source_id  TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  parent_id  TEXT REFERENCES sections(id) ON DELETE CASCADE,
  title      TEXT NOT NULL,
  level      INTEGER NOT NULL DEFAULT 1 CHECK (level BETWEEN 1 AND 6),
  ord        INTEGER NOT NULL,                 -- depth-first order
  char_start INTEGER NOT NULL CHECK (char_start >= 0),
  char_end   INTEGER NOT NULL CHECK (char_end > char_start),
  page_start INTEGER,
  page_end   INTEGER,
  kind       TEXT NOT NULL DEFAULT 'body'
               CHECK (kind IN ('abstract','introduction','related','method',
                               'results','discussion','conclusion','references',
                               'appendix','body')),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX ix_sections_source ON sections(source_id, ord);
CREATE INDEX ix_sections_parent ON sections(parent_id);
```

Ranges are original `docText` offsets, end-exclusive. A references section is kept but excluded from brief prompting by default.

### anchors
```sql
CREATE TABLE anchors (
  id          TEXT PRIMARY KEY,
  source_id   TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  section_id  TEXT REFERENCES sections(id) ON DELETE SET NULL,
  owner_kind  TEXT NOT NULL CHECK (owner_kind IN ('brief_claim','note_ref','annotation')),
  owner_id    TEXT NOT NULL,
  quote_index INTEGER NOT NULL DEFAULT 0,
  quote       TEXT NOT NULL CHECK (length(quote) <= 500),
  page        INTEGER,
  rects_json  TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(rects_json)),
  prefix      TEXT NOT NULL DEFAULT '',
  suffix      TEXT NOT NULL DEFAULT '',
  char_start  INTEGER,
  char_end    INTEGER,
  method      TEXT NOT NULL CHECK (method IN ('exact','fuzzy','context','orphan')),
  confidence  REAL NOT NULL DEFAULT 0 CHECK (confidence BETWEEN 0 AND 1),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  orphaned_at TEXT,
  CHECK (method <> 'orphan' OR page IS NULL)
);
CREATE UNIQUE INDEX ux_anchors_owner ON anchors(owner_kind, owner_id, quote_index);
CREATE INDEX ix_anchors_source ON anchors(source_id, method);
CREATE INDEX ix_anchors_page ON anchors(source_id, page);
CREATE INDEX ix_anchors_owner_id ON anchors(owner_kind, owner_id);
```

`rects_json` is `[{page,x,y,w,h}]` in PDF points, top-left origin. `char_start`/`char_end` are original offsets and are nullable for orphans. Prefix/suffix are at most 32 original characters, whitespace-collapsed.

### annotations
```sql
CREATE TABLE annotations (
  id         TEXT PRIMARY KEY,
  source_id  TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  anchor_id  TEXT REFERENCES anchors(id) ON DELETE SET NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('highlight','underline','strike','note')),
  color      TEXT NOT NULL DEFAULT 'yellow'
               CHECK (color IN ('yellow','green','blue','pink','purple')),
  page       INTEGER NOT NULL CHECK (page >= 1),
  rects_json TEXT NOT NULL CHECK (json_valid(rects_json)),
  body_md    TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  deleted_at TEXT
);
CREATE INDEX ix_annotations_source ON annotations(source_id, page);
CREATE INDEX ix_annotations_anchor ON annotations(anchor_id);
```

The annotation owns its rendered rectangles (user-selected truth); the anchor owns the text and quote. Re-anchoring updates the anchor, and the UI can re-derive rects for annotation jumps without moving the visual highlight.

### briefs
```sql
CREATE TABLE briefs (
  id                 TEXT PRIMARY KEY,
  source_id          TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  content_hash       TEXT NOT NULL,
  prompt_version     TEXT NOT NULL,              -- brief@5 (hosted) / brief-local@2 (local)
  model              TEXT NOT NULL,              -- anthropic/claude-...
  provider           TEXT,                       -- NULL on rows saved before 0008
  status             TEXT NOT NULL DEFAULT 'queued'
                       CHECK (status IN ('queued','running','ready','failed','stale')),
  file_path          TEXT NOT NULL,              -- sources/<id>/brief.json
  claim_count        INTEGER NOT NULL DEFAULT 0,
  resolved_count     INTEGER NOT NULL DEFAULT 0,
  grounding_coverage REAL NOT NULL DEFAULT 0 CHECK (grounding_coverage BETWEEN 0 AND 1),
  tokens_in          INTEGER NOT NULL DEFAULT 0,
  tokens_out         INTEGER NOT NULL DEFAULT 0,
  cost_usd           REAL NOT NULL DEFAULT 0,
  warnings_json      TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(warnings_json)),
  error_code         TEXT,
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  finished_at        TEXT
);
CREATE UNIQUE INDEX ux_briefs_cache
  ON briefs(source_id, content_hash, prompt_version, model);
CREATE INDEX ix_briefs_source ON briefs(source_id, created_at DESC);
CREATE INDEX ix_briefs_status ON briefs(status);
```

The brief body stays in `brief.json`; the row exists for cache lookup, cost totals, coverage queries, and its own status. Multiple briefs per paper are retained (different model/prompt), at most one marked `ready` per cache key. The row's `status` is written by `brief_save`, not by a job: no job runner exists yet (ARCHITECTURE section 9).

`provider` is the id that produced the latest run (`mock`, `ollama`, `opencode`, `anthropic`, ...), added by `0008_brief_provider.sql` so `brief_usage_month` can tell a billed run from a local or subscription one. It is nullable because rows saved before the column have no known provider and are still priced by model. Usage is accumulated per row, so a section regenerated with a different provider overwrites the attribution for the whole row; the budget treats the row's total as the latest provider's.

The body's `brief.truncation` field is app-written input accounting and optional on read: a body stored before the field existed parses with `truncation: []`. It holds one entry per over-budget section (`sectionId`, `charsSent`, `charsTotal`), counts only, never quote or section text.

The body's `brief.skipped` field is app-written too, and optional on read: one entry per section the per-section runner dropped after two failed attempts, ids and error codes only (`sectionId`, `code`), never the section text. Those ids are exactly the sections absent from `brief.sections`.

### notes and note_refs
```sql
CREATE TABLE notes (
  id         TEXT PRIMARY KEY,
  title      TEXT NOT NULL DEFAULT '',
  body_md    TEXT NOT NULL DEFAULT '',
  source_id  TEXT REFERENCES sources(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  deleted_at TEXT
);
CREATE INDEX ix_notes_updated ON notes(updated_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX ix_notes_source ON notes(source_id) WHERE source_id IS NOT NULL;
CREATE TABLE note_refs (
  id         TEXT PRIMARY KEY,
  note_id    TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
  source_id  TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  anchor_id  TEXT REFERENCES anchors(id) ON DELETE SET NULL,
  cite_key   TEXT NOT NULL,
  locator    TEXT,                               -- "p. 4" / "sec. 3.2"
  quote      TEXT,
  page       INTEGER,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX ix_note_refs_note ON note_refs(note_id);
CREATE INDEX ix_note_refs_source ON note_refs(source_id);
CREATE INDEX ix_note_refs_anchor ON note_refs(anchor_id);
```

`note_refs` is the passage-level link. The citation picker inserts the Markdown marker (`[@key]` or `[@key, p. 4]`) and the row; the row lets the exporter and backlink view work without parsing Markdown.

A passage ref owns at most one anchor: `anchors.owner_kind = 'note_ref'`, `anchors.owner_id = note_refs.id`, `quote_index = 0`, and `note_refs.anchor_id` points back at it. Re-saving the same passage deletes and replaces that one row, so the unique owner index is never tripped. The anchor keeps the quote, context and char range; `note_refs.page` mirrors the anchor page for list queries. A ref saved without a selected passage keeps `anchor_id` and `page` NULL and reads as pending.

`anchors.owner_id` is not a foreign key, so cleanup is explicit: deleting a ref deletes its anchor, and a note's cascade through `note_refs` takes those anchors with it (the note refresh path in `db::note_refs` does the same for rows a body no longer cites).

### collections (retired)

`0004_drop_collections.sql` removes the dormant `collections` and `collection_items` tables created by `0001_init.sql`. They never had a UI in v1, so there is no data to migrate; the source rows they referenced stay untouched.

### board_nodes, board_edges and board_view

`0003_board.sql` rebuilds the v1 board tables around the renderer's node and
edge shapes. A paper/note node may keep a display snapshot after its library row
is purged, so `source_id`/`note_id` are nullable; when one is present it remains
a foreign key with `ON DELETE CASCADE`. `parent_id` is the group frame a card
belongs to, and `ON DELETE SET NULL` keeps the card when the group is removed.

```sql
CREATE TABLE board_nodes (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('paper','note','group','text')),
  source_id  TEXT REFERENCES sources(id) ON DELETE CASCADE,
  note_id    TEXT REFERENCES notes(id) ON DELETE CASCADE,
  x          REAL NOT NULL,
  y          REAL NOT NULL,
  w          REAL NOT NULL DEFAULT 280 CHECK (w >= 120),
  h          REAL NOT NULL DEFAULT 160 CHECK (h >= 60),
  z          INTEGER NOT NULL DEFAULT 0,
  color      TEXT,
  label      TEXT,
  collapsed  INTEGER NOT NULL DEFAULT 0 CHECK (collapsed IN (0,1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
  parent_id  TEXT REFERENCES board_nodes(id) ON DELETE SET NULL,
  title      TEXT,
  body       TEXT,
  CHECK (
    (kind = 'paper' AND note_id IS NULL) OR
    (kind = 'note'  AND source_id IS NULL) OR
    (kind IN ('group','text') AND source_id IS NULL AND note_id IS NULL)
  )
);
CREATE INDEX ix_board_nodes_source ON board_nodes(source_id);
CREATE INDEX ix_board_nodes_note ON board_nodes(note_id);
CREATE INDEX ix_board_nodes_project
  ON board_nodes(project_id) WHERE project_id IS NOT NULL;
CREATE INDEX ix_board_nodes_parent
  ON board_nodes(parent_id) WHERE parent_id IS NOT NULL;
CREATE TABLE board_edges (
  id             TEXT PRIMARY KEY,
  source_node_id TEXT NOT NULL REFERENCES board_nodes(id) ON DELETE CASCADE,
  target_node_id TEXT NOT NULL REFERENCES board_nodes(id) ON DELETE CASCADE,
  kind           TEXT NOT NULL DEFAULT 'related'
                   CHECK (kind IN ('related','cites','extends','supports','contradicts')),
  label          TEXT,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (source_node_id, target_node_id, kind),
  CHECK (source_node_id <> target_node_id)
);
CREATE INDEX ix_board_edges_target ON board_edges(target_node_id);
CREATE TABLE board_view (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  x          REAL NOT NULL,
  y          REAL NOT NULL,
  zoom       REAL NOT NULL CHECK (zoom > 0),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
```

`title` is the display snapshot shown when a referenced paper or note is gone;
`body` is a free-text card's Markdown. `board_edges.kind` matches the five
relation kinds the UI offers, including `extends`; the v1 `custom` value had no
writer and is migrated to `related`. `board_view` is the single implicit
board's pan/zoom row (`id = 1`), so v1's one-board assumption needs no `boards`
table yet.

v1 has one implicit board; a `boards` table is deliberately omitted until multiple boards are a real requirement. Deleting a paper cascades its node and that node's edges; notes referenced by a node cascade too, so the UI warns before deleting a note that is on the board. A purged paper or note leaves the card behind as a snapshot: the writer drops the dead reference instead of failing the foreign key.

### jobs
```sql
CREATE TABLE jobs (
  id             TEXT PRIMARY KEY,
  kind           TEXT NOT NULL CHECK (kind IN (
                   'ingest.copy','ingest.metadata','ingest.extract',
                   'brief.generate','brief.anchor','reanchor.source',
                   'export.citation','export.bibliography',
                   'backup.create','maintenance.purge')),
  source_id      TEXT REFERENCES sources(id) ON DELETE CASCADE,
  status         TEXT NOT NULL DEFAULT 'queued'
                   CHECK (status IN ('queued','running','done','failed','cancelled')),
  priority       INTEGER NOT NULL DEFAULT 100,
  attempts       INTEGER NOT NULL DEFAULT 0,
  max_attempts   INTEGER NOT NULL DEFAULT 3,
  payload_json   TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(payload_json)),
  progress       REAL NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 1),
  lease_until    TEXT,
  error_code     TEXT,
  error_message  TEXT,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  started_at     TEXT,
  finished_at    TEXT
);
CREATE INDEX ix_jobs_claim ON jobs(status, priority, created_at);
CREATE INDEX ix_jobs_source ON jobs(source_id, created_at DESC);
CREATE INDEX ix_jobs_lease ON jobs(status, lease_until);
```

The table and its kind CHECK are applied by `0001_init.sql`, but the queue behind them is planned: no runner claims a row and no command enqueues one, so the kinds are the target set from `docs/ARCHITECTURE.md` section 9 rather than a set in use. `merge` moves existing rows to the keeper and is the only writer. A new kind still needs the next migration (section 4) so the CHECK matches what a future handler can claim.

### settings
```sql
CREATE TABLE settings (
  key        TEXT PRIMARY KEY,
  value_json TEXT NOT NULL CHECK (json_valid(value_json)),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
```

Settings hold preferences, provider selection, model ids, budget caps, and key *references* (`{"provider":"anthropic","account":"researchSpace/anthropic"}`). Secrets are never stored here; they live in the OS keychain.

`llm.baseUrl` holds the OpenAI-compatible chat-completions root (empty or `https://`); the `opencode` provider fails with `E_VALIDATION` until it is set to a non-empty https URL.

### projects

Applied in `0002_projects.sql` (M7-01), forward-only over `0001_init.sql`; `src-tauri/src/db/projects.rs` and the `projects_*` / `project_sources_*` commands are the readers and writers. Existing rows get `project_id = NULL`, so a v1 library upgrades as "All projects" with nothing to move.

```sql
-- The switcher list. Archiving sets archived_at; the row, its memberships and
-- its scoped notes stay.
CREATE TABLE projects (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL COLLATE NOCASE UNIQUE,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  archived_at TEXT
);
CREATE INDEX ix_projects_live ON projects(archived_at) WHERE archived_at IS NULL;

-- Membership. A paper may sit in several projects and is never copied.
CREATE TABLE project_sources (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  source_id  TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  added_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (project_id, source_id)
);
CREATE INDEX ix_project_sources_source ON project_sources(source_id);

-- Scoping columns; NULL means visible in every project.
ALTER TABLE notes       ADD COLUMN project_id TEXT REFERENCES projects(id) ON DELETE SET NULL;
ALTER TABLE board_nodes ADD COLUMN project_id TEXT REFERENCES projects(id) ON DELETE SET NULL;
CREATE INDEX ix_notes_project ON notes(project_id) WHERE project_id IS NOT NULL;
CREATE INDEX ix_board_nodes_project ON board_nodes(project_id) WHERE project_id IS NOT NULL;
```

`0002` also scoped `collections`; `0004_drop_collections.sql` retired that table, so only these two scoped columns remain.

- `projects.name`: trimmed to 1-120 characters and unique case-insensitively (`COLLATE NOCASE`); archiving sets `archived_at` and keeps the row, its memberships and its scoped notes, and deleting a project is not offered in v1.
- `notes.project_id`: a note belongs to the project it was written for, because a thesis-chapter note is not grant material; NULL keeps quick-capture notes and pre-projects notes visible everywhere.
- `board_nodes.project_id`: a board is one project's argument map, so nodes and their edges scope with it; a node with NULL appears on every board and is the migration state of the existing board.

`ON DELETE SET NULL` on the scoping columns is deliberate: deleting a project must never delete notes or board layout, it only files them back under All projects. Membership rows do cascade, but archiving is the normal off-switch and keeps them. SQLite accepts these `ALTER TABLE ... ADD COLUMN` forms because the default is NULL.

## 3. Full-text search
```sql
CREATE VIRTUAL TABLE source_fts USING fts5(
  source_id UNINDEXED,
  title,
  authors,
  abstract,
  body,
  tokenize = 'unicode61 remove_diacritics 2'
);
CREATE TRIGGER trg_sources_fts_insert AFTER INSERT ON sources BEGIN
  INSERT INTO source_fts(source_id, title, authors, abstract, body)
  VALUES (new.id, new.title, new.authors_text, COALESCE(new.abstract,''), '');
END;
CREATE TRIGGER trg_sources_fts_update
AFTER UPDATE OF title, authors_text, abstract ON sources BEGIN
  UPDATE source_fts
     SET title = new.title,
         authors = new.authors_text,
         abstract = COALESCE(new.abstract,'')
   WHERE source_id = new.id;
END;
CREATE TRIGGER trg_sources_fts_delete AFTER DELETE ON sources BEGIN
  DELETE FROM source_fts WHERE source_id = old.id;
END;
CREATE VIRTUAL TABLE note_fts USING fts5(
  note_id UNINDEXED,
  title,
  body,
  tokenize = 'unicode61 remove_diacritics 2'
);
CREATE TRIGGER trg_notes_fts_insert AFTER INSERT ON notes BEGIN
  INSERT INTO note_fts(note_id, title, body) VALUES (new.id, new.title, new.body_md);
END;
CREATE TRIGGER trg_notes_fts_update AFTER UPDATE OF title, body_md ON notes BEGIN
  UPDATE note_fts SET title = new.title, body = new.body_md WHERE note_id = new.id;
END;
CREATE TRIGGER trg_notes_fts_delete AFTER DELETE ON notes BEGIN
  DELETE FROM note_fts WHERE note_id = old.id;
END;
```

`source_fts.body` holds the paper's text layer (`docText`, no layout). Its lifecycle:

- **Write on import.** After a successful extraction the renderer calls `source_fts_body_set(sourceId, text)` once. The command validates the id against the store path guard, rejects text over **8 MiB** with `E_VALIDATION`, strips NUL and other control characters (keeping `\n` and `\t`), truncates to the cap on a character boundary, and runs `UPDATE source_fts SET body = ? WHERE source_id = ?`. It never touches `sources`, so the metadata triggers cannot clobber it (the update trigger lists only title, authors, and abstract). An unknown source is `E_NOT_FOUND`; empty text is allowed and clears the row.
- **Durable copy.** The same sanitized text is written to `sources/<id>/search-body.txt` (plain UTF-8). This is the file the backfill reads. It is deliberately not `text.json`, which is reserved for the structured extraction cache described in `docs/ARCHITECTURE.md` section 12.
- **Backfill on launch.** Once per app start, after `app:ready`, the renderer calls `sources_fts_backfill()`. For every live source (`deleted_at IS NULL`) it reads `search-body.txt`, sanitizes/truncates it, and rewrites the FTS row. The result is `{ updated, skipped, failed }`: `updated` rows were re-indexed (including a cleared empty body), `skipped` live sources have no stored text yet (not extracted, or a metadata-only import), and `failed` rows had a file that could not be read or decoded. The sweep is idempotent, per-row failures never abort it, and soft-deleted sources are ignored. It re-indexes copies that were stored on import; it **cannot recover a paper whose text was never stored** (any import from before this lifecycle landed), so those papers stay title/abstract-only until they are re-imported or the reader persists their extracted text.
- **Truth signal.** `search_all` also returns `hasIndexedBody`: `false` when no live source has a non-empty body. The Search page uses it for the "paper text is indexed after import" hint instead of pretending the index is warm.

A source with no body still matches on title, authors, and abstract.

Search: `SELECT source_id, snippet(source_fts,3,'[',']','...',12) FROM source_fts WHERE source_fts MATCH ? ORDER BY bm25(source_fts) LIMIT 50`. Tag filter: `EXISTS (SELECT 1 FROM json_each(tags_json) WHERE value = ? COLLATE NOCASE)`.

## 4. Migration policy
- Files live in `src-tauri/migrations/NNNN_short_name.sql`, starting at `0001_init.sql`.
- Applied in ascending order inside one transaction each; the runner records `schema_migrations` and refuses to start if the DB version is newer than the binary.
- Forward-only. No down migrations. A mistake is fixed by the next migration; destructive changes require a backup first (the migration runner snapshots `researchspace.db` with `VACUUM INTO` to `<data dir>/backups/pre-migration-NNNN.db` when the database already has migrations applied, where NNNN is the newest pending version). Never edit an applied file; reviews check the highest version against `schema_migrations` in a fixture DB.
- Adding a table/column requires: migration, TS types in `src/db/types.ts`, serde structs, a migration test from the previous version, and an update to this document. `PRAGMA user_version` is set to the highest applied version as a fast check.
- Startup sequence: open, `foreign_keys=ON`, `journal_mode=WAL`, migrate, integrity check (`PRAGMA quick_check`) at most weekly, then start job runners once they exist (planned, `docs/ARCHITECTURE.md` section 9; nothing starts them today).

## 5. CSL-JSON rationale
- CSL-JSON is the only interchange format that citation-js renders to APA, Chicago, IEEE, Vancouver, and BibTeX/RIS without a lossy intermediate. Storing BibTeX would lose structured names and dates; storing a custom schema would require mapping both ways.
- The full record is preserved in `csl_json`, including fields we do not display (ISSN, publisher-place, event, editors). Exporters get the original object plus our generated `cite_key`.
- Derived columns exist because CSL is JSON: SQLite cannot index `csl_json->>'title'` efficiently across 2,000 rows for sorting and FTS ranking. One transaction writes both, and a test asserts they agree.
- CSL type mapping used by import: `article-journal`, `paper-conference`, `book`, `chapter`, `thesis`, `report`, `webpage`, `manuscript`, `preprint`. Unknown types fall back to `document` and are flagged for review.
- Names are stored structurally in CSL (`author: [{family, given}]`); `authors_text` is `family` joined by `; ` for display and search only.
- Importing BibTeX/RIS creates CSL via citation-js; unknown fields are kept in `csl_json` when the parser preserves them. If a round trip drops a field, the original file is retained in `source_files` with role `supplement`.

## 6. Deletion and retention
| Action | Behaviour |
|---|---|
| Delete paper | `sources.deleted_at = now`; list, search and project membership counts exclude it; its notes, briefs and `sources/<id>/` files stay until purge |
| Purge paper | `maintenance_purge` (Settings → Storage) deletes the soft-deleted `sources` rows (cascade) and their `sources/<id>/` trees; permanent |
| Delete note | Soft delete; board node stays but renders "deleted note" until removed |
| Delete annotation | Soft delete; anchors kept for note references |
| Failed brief | Row retained with `status='failed'`; `brief.json` may be absent |
| Orphaned anchor | Retained with `method='orphan'`; never auto-deleted |

Deletion is soft: `source_delete` sets `deleted_at` and leaves rows, `sources/<id>/` files and dependent anchors in place. Purging is a user action in Settings → Storage (`maintenance_deleted_summary`, then `maintenance_purge`): it deletes the soft-deleted `sources` rows — every dependent row cascades — and their `sources/<id>/` trees, and nothing runs on a schedule in v1.

The downloaded runtime (`<local data>/runtime/ollama/<version>/`) and model blobs (`<local data>/models`) live under the app local data directory, not in SQLite, so no row purge or migration touches them and uninstalling keeps them unless the user deletes that directory.

