-- M7-01: projects.
--
-- A project scopes the library, notes, collections and board without copying a
-- paper: membership is a join row and one paper may sit in several projects.
-- Archiving is the off-switch; it keeps the row, its memberships and its scoped
-- notes. Deleting a project is not offered in v1 (a future migration can add it).
--
-- The scoping columns on `notes`, `collections` and `board_nodes` are nullable;
-- NULL means "visible in every project", which is also the state of every row
-- that existed before this migration. `ON DELETE SET NULL` is deliberate: a
-- project delete must never delete notes or board layout.

CREATE TABLE projects (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL COLLATE NOCASE UNIQUE,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  archived_at TEXT
);
CREATE INDEX ix_projects_live ON projects(archived_at) WHERE archived_at IS NULL;

CREATE TABLE project_sources (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  source_id  TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  added_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (project_id, source_id)
);
CREATE INDEX ix_project_sources_source ON project_sources(source_id);

ALTER TABLE notes       ADD COLUMN project_id TEXT REFERENCES projects(id) ON DELETE SET NULL;
ALTER TABLE collections ADD COLUMN project_id TEXT REFERENCES projects(id) ON DELETE SET NULL;
ALTER TABLE board_nodes ADD COLUMN project_id TEXT REFERENCES projects(id) ON DELETE SET NULL;

CREATE INDEX ix_notes_project ON notes(project_id) WHERE project_id IS NOT NULL;
CREATE INDEX ix_collections_project ON collections(project_id) WHERE project_id IS NOT NULL;
CREATE INDEX ix_board_nodes_project ON board_nodes(project_id) WHERE project_id IS NOT NULL;
