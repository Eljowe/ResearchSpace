-- 0003_board.sql - persist the board layout.
--
-- The board tables shipped in 0001 but no writer existed, so this migration
-- rebuilds them around the renderer's BoardNode: a group parent, the display
-- snapshot title, the free-text body, and the five relation kinds the UI
-- actually offers. It also gives the implicit single board somewhere to store
-- its viewport.
--
-- `parent_id` is the group frame a card belongs to; `ON DELETE SET NULL` keeps
-- the card when its group is removed, matching `removeNodeFromBoard` in the
-- renderer. `title` is the display snapshot shown when a referenced paper or
-- note is gone; `body` is the free-text card's Markdown.
--
-- `source_id`/`note_id` stay foreign keys for live references, but the old
-- CHECK required every paper/note node to carry one. A node whose paper is
-- purged must survive as a readable snapshot, so the reference may now be
-- NULL: the board writes it without a dangling id and keeps the card.
--
-- `board_edges.kind` had `'custom'`, which the renderer never writes, and was
-- missing `'extends'`. Rebuilding the table is the only way to change a CHECK
-- constraint in SQLite; no v1 row was ever written by the app, and any
-- hand-made `'custom'` row becomes `'related'`.
--
-- Forward-only. Never edit an applied file; add the next numbered migration.

-- Keep the v1 edge rows aside; the old table is dropped so board_nodes can be
-- rebuilt without its children.
CREATE TABLE board_edges_legacy AS SELECT * FROM board_edges;
DROP TABLE board_edges;

CREATE TABLE board_nodes_rebuild (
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
  parent_id  TEXT REFERENCES board_nodes_rebuild(id) ON DELETE SET NULL,
  title      TEXT,
  body       TEXT,
  CHECK (
    (kind = 'paper' AND note_id IS NULL) OR
    (kind = 'note'  AND source_id IS NULL) OR
    (kind IN ('group','text') AND source_id IS NULL AND note_id IS NULL)
  )
);

INSERT INTO board_nodes_rebuild (
  id, kind, source_id, note_id, x, y, w, h, z, color, label, collapsed,
  created_at, updated_at, project_id, parent_id, title, body
)
SELECT id, kind, source_id, note_id, x, y, w, h, z, color, label, collapsed,
       created_at, updated_at, project_id, NULL, NULL, NULL
  FROM board_nodes;

DROP TABLE board_nodes;
ALTER TABLE board_nodes_rebuild RENAME TO board_nodes;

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

INSERT INTO board_edges (id, source_node_id, target_node_id, kind, label, created_at)
SELECT id,
       source_node_id,
       target_node_id,
       CASE kind WHEN 'custom' THEN 'related' ELSE kind END,
       label,
       created_at
  FROM board_edges_legacy;

DROP TABLE board_edges_legacy;
CREATE INDEX ix_board_edges_target ON board_edges(target_node_id);

-- The single implicit board's viewport (docs/DATA-MODEL.md: no `boards` table
-- until multiple boards are a real requirement). `id = 1` keeps one row.
CREATE TABLE board_view (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  x          REAL NOT NULL,
  y          REAL NOT NULL,
  zoom       REAL NOT NULL CHECK (zoom > 0),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
