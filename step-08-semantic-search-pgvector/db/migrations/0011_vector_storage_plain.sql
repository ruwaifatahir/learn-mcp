-- migrate:up

-- Keep each embedding inside its row, so Postgres can tell when the HNSW
-- index (migration 0010) is worth using.
--
-- A 1,024-number vector takes 4,104 bytes, more than Postgres's ~2 KB limit
-- for keeping a value in the row, so by default each one is moved out to a
-- side table (TOAST). The planner then prices a full scan by the small main
-- table alone, not counting the fetch of every vector from TOAST, and judges
-- the scan cheaper than the index at every size. Measured on 50,030 passages
-- (step 8, EXPLAIN ANALYZE as the connector role): with the default storage it scanned all
-- 30,000 rows of one company in 230 ms and never chose the index; with PLAIN
-- it chose the index and answered in 2 ms, and still chose the exact scan,
-- through the company's key, for companies with a few hundred rows.
--
-- PLAIN keeps the value in the row (pgvector's own advice). The cost: one
-- 4 KB vector per 8 KB page, so about 7.8 MB per 1,000 passages instead of
-- about 5.4 MB. It applies to rows written from now on; npm run embed and
-- add_policy_document rewrite their rows, so re-run npm run embed after
-- migrating to move existing vectors.
ALTER TABLE policy_passages ALTER COLUMN embedding SET STORAGE PLAIN;
ALTER TABLE products ALTER COLUMN description_embedding SET STORAGE PLAIN;

-- migrate:down

ALTER TABLE policy_passages ALTER COLUMN embedding SET STORAGE EXTENDED;
ALTER TABLE products ALTER COLUMN description_embedding SET STORAGE EXTENDED;
