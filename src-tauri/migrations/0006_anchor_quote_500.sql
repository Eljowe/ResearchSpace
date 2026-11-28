-- The brief prompt and `src/lib/text/quoteBounds.ts` allow a verbatim quote of
-- up to 500 characters, but the initial anchors CHECK stopped at 400, so a
-- valid paid generation failed at save. Rebuild the table with the wider bound.
--
-- SQLite cannot alter a CHECK in place. `DROP TABLE anchors` runs an implicit
-- DELETE while foreign keys are on, and that fires `ON DELETE SET NULL` on
-- `annotations.anchor_id` and `note_refs.anchor_id`. Both sides are copied
-- first and restored after the rebuilt table is populated, so the references
-- survive whether or not the connection enforces foreign keys. Every row keeps
-- its id, so the saved values still point at the same anchor.
--
-- The migration runner applies each file inside one transaction; the temporary
-- tables (and their contents) roll back with it on failure.

CREATE TEMP TABLE anchors_backup AS SELECT * FROM anchors;
CREATE TEMP TABLE annotations_anchor_backup AS
  SELECT id, anchor_id FROM annotations WHERE anchor_id IS NOT NULL;
CREATE TEMP TABLE note_refs_anchor_backup AS
  SELECT id, anchor_id FROM note_refs WHERE anchor_id IS NOT NULL;

DROP TABLE anchors;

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

INSERT INTO anchors
    (id, source_id, section_id, owner_kind, owner_id, quote_index, quote, page,
     rects_json, prefix, suffix, char_start, char_end, method, confidence,
     created_at, updated_at, orphaned_at)
SELECT
    id, source_id, section_id, owner_kind, owner_id, quote_index, quote, page,
    rects_json, prefix, suffix, char_start, char_end, method, confidence,
    created_at, updated_at, orphaned_at
FROM anchors_backup;

UPDATE annotations
   SET anchor_id = (SELECT backup.anchor_id
                      FROM annotations_anchor_backup backup
                     WHERE backup.id = annotations.id)
 WHERE id IN (SELECT id FROM annotations_anchor_backup);

UPDATE note_refs
   SET anchor_id = (SELECT backup.anchor_id
                      FROM note_refs_anchor_backup backup
                     WHERE backup.id = note_refs.id)
 WHERE id IN (SELECT id FROM note_refs_anchor_backup);

DROP TABLE note_refs_anchor_backup;
DROP TABLE annotations_anchor_backup;
DROP TABLE anchors_backup;
