-- Development seed. NOT a migration: reference data does not belong in the
-- schema history, and production must never inherit demo rows.
INSERT INTO items (name)
SELECT * FROM (VALUES
  ('first deploy'),
  ('read the runbook'),
  ('prove zero downtime')
) AS seed(name)
WHERE NOT EXISTS (SELECT 1 FROM items);
