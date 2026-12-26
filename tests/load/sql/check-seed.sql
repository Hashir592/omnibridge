-- The bulk load skipped the foreign keys, so prove them all here: every row of the load test's
-- workspaces points at rows that are there. Raises an error that names the first broken one.
\set ON_ERROR_STOP on
SET client_min_messages = warning;
DO $$
DECLARE
  fk record;
  missing bigint;
BEGIN
  FOR fk IN
    SELECT c.conname, c.conrelid::regclass AS child, c.confrelid::regclass AS parent,
           string_agg(format('p.%I = c.%I', pa.attname, ca.attname), ' AND ') AS same,
           string_agg(format('c.%I IS NOT NULL', ca.attname), ' AND ') AS given
      FROM pg_constraint c
      CROSS JOIN LATERAL unnest(c.conkey, c.confkey) AS k (child_col, parent_col)
      JOIN pg_attribute ca ON ca.attrelid = c.conrelid AND ca.attnum = k.child_col
      JOIN pg_attribute pa ON pa.attrelid = c.confrelid AND pa.attnum = k.parent_col
     WHERE c.contype = 'f' AND c.connamespace = 'app'::regnamespace
       AND EXISTS (SELECT 1 FROM pg_attribute w
                    WHERE w.attrelid = c.conrelid AND w.attname = 'workspace_id')
     GROUP BY c.oid, c.conname, c.conrelid, c.confrelid
     ORDER BY c.conname
  LOOP
    EXECUTE format(
      'SELECT count(*) FROM %s c WHERE c.workspace_id BETWEEN %L AND %L AND %s '
      'AND NOT EXISTS (SELECT 1 FROM %s p WHERE %s)',
      fk.child, '10ad7e57-0000-4000-8000-000000000000', '10ad7e57-0000-4000-8000-ffffffffffff',
      fk.given, fk.parent, fk.same) INTO missing;
    IF missing > 0 THEN
      RAISE EXCEPTION 'load test: % rows of % break %', missing, fk.child, fk.conname;
    END IF;
  END LOOP;
END
$$;
