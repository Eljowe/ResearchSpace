-- Records when a paper was last opened in the reader. Written on open, not on
-- every scroll; NULL means the paper has never been read in this library.
ALTER TABLE sources ADD COLUMN last_read_at TEXT;
