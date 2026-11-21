-- 0001_init.sql - initial schema.
--
-- Transcribed from docs/DATA-MODEL.md sections 2 and 3, which is normative.
-- The PRAGMA statements printed in that document (journal_mode, foreign_keys,
-- synchronous, busy_timeout) are connection settings and live in
-- `src-tauri/src/db/connection.rs`: `journal_mode` cannot be changed inside the
-- transaction the runner wraps around each migration.
--
-- Forward-only. Never edit an applied file; add the next numbered migration.

CREATE TABLE schema_migrations (
  version    INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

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

CREATE TABLE anchors (
  id          TEXT PRIMARY KEY,
  source_id   TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  section_id  TEXT REFERENCES sections(id) ON DELETE SET NULL,
  owner_kind  TEXT NOT NULL CHECK (owner_kind IN ('brief_claim','note_ref','annotation')),
  owner_id    TEXT NOT NULL,
  quote_index INTEGER NOT NULL DEFAULT 0,
  quote       TEXT NOT NULL CHECK (length(quote) <= 400),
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

CREATE TABLE briefs (
  id                 TEXT PRIMARY KEY,
  source_id          TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  content_hash       TEXT NOT NULL,
  prompt_version     TEXT NOT NULL,              -- brief@1
  model              TEXT NOT NULL,              -- anthropic/claude-...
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

CREATE TABLE collections (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120),
  parent_id  TEXT REFERENCES collections(id) ON DELETE CASCADE,
  color      TEXT,
  ord        INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE UNIQUE INDEX ux_collections_name
  ON collections(COALESCE(parent_id,''), name COLLATE NOCASE);

CREATE TABLE collection_items (
  collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  source_id     TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  position      INTEGER NOT NULL DEFAULT 0,
  added_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (collection_id, source_id)
);
CREATE INDEX ix_collection_items_source ON collection_items(source_id);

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
  CHECK (
    (kind = 'paper' AND source_id IS NOT NULL) OR
    (kind = 'note'  AND note_id IS NOT NULL) OR
    (kind IN ('group','text'))
  )
);
CREATE INDEX ix_board_nodes_source ON board_nodes(source_id);
CREATE INDEX ix_board_nodes_note ON board_nodes(note_id);

CREATE TABLE board_edges (
  id             TEXT PRIMARY KEY,
  source_node_id TEXT NOT NULL REFERENCES board_nodes(id) ON DELETE CASCADE,
  target_node_id TEXT NOT NULL REFERENCES board_nodes(id) ON DELETE CASCADE,
  kind           TEXT NOT NULL DEFAULT 'related'
                   CHECK (kind IN ('related','cites','supports','contradicts','custom')),
  label          TEXT,
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (source_node_id, target_node_id, kind),
  CHECK (source_node_id <> target_node_id)
);
CREATE INDEX ix_board_edges_target ON board_edges(target_node_id);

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

CREATE TABLE settings (
  key        TEXT PRIMARY KEY,
  value_json TEXT NOT NULL CHECK (json_valid(value_json)),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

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
