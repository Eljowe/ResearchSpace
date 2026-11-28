-- Every import hashes the picked file and then looks the digest up in
-- `sources.content_hash` (duplicate check, `find_source_id_by_content_hash`).
-- The extraction cache resolves the same column per read. Neither went through
-- an index: the check scanned `sources`, and the duplicate probe ran for every
-- import.
--
-- Not UNIQUE: soft-deleted sources keep their row and digest until a purge, and
-- two rows can legitimately share bytes while a merge or repair is in flight.
CREATE INDEX IF NOT EXISTS ix_sources_content_hash ON sources(content_hash);
