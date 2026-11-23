-- M7: retire the dormant collections feature.
--
-- The v1 schema created `collections` and `collection_items` for a future
-- reading-list UI, but no screen ever used them. Dropping them removes the
-- tables, their indexes and any stored memberships; sources, briefs, notes and
-- every other library row are untouched. `project_id` on `collections` from
-- 0002 goes with the table.

DROP TABLE IF EXISTS collection_items;
DROP TABLE IF EXISTS collections;
