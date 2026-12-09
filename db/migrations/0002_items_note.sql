-- 0002 EXPAND: add a nullable column.
--
-- Rules this file follows (see docs/RUNBOOK.md -> migrations):
--   1. additive only: no DROP, no RENAME, no NOT NULL on an existing table.
--   2. the previous release must keep working while this is already applied,
--      because old pods are still serving when the pre-upgrade Job runs.
--
-- The matching CONTRACT step (dropping an old column, adding NOT NULL) would be
-- a later migration, released only after no process reads the old shape.
--
-- No index: the column is optional free text and is never filtered on.

ALTER TABLE items ADD COLUMN IF NOT EXISTS note TEXT;
