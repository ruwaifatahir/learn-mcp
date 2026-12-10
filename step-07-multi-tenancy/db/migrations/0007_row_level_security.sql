-- migrate:up

-- Row-level security (book lessons 19.8 and 19.9): Postgres itself filters
-- every business table by company, so a query that forgets its org_id filter
-- still can't see or write another company's rows.
--
-- On every table that has an org_id (the five tables the tools use, and the
-- staging tables from step 5):
-- - ENABLE turns the policies on.
-- - FORCE applies them to the table's owner too. Without it the owner, who
--   runs migrations and the seed script, would skip them silently.
-- - One policy, tenant_isolation, for every command and every role (PUBLIC),
--   not only the connector, so no role is left out by mistake:
--   - USING decides which existing rows a query can see, update or delete.
--   - WITH CHECK decides which new or changed rows may be written. It is the
--     same test, so nobody can write a row for another company.
--
-- The company is read with current_setting('app.tenant_id', true). The
-- `true` means "missing is NULL, not an error", and org_id = NULL is never
-- true, so a query with no company set sees nothing (fails closed).
-- src/db.ts forTenant sets it for each transaction; scripts/seed.ts does the
-- same. Roles with BYPASSRLS still skip all of this: a superuser, and Neon's
-- neondb_owner. The connector has neither (db/migrations/0006).
--
-- A later migration that changes business rows must set the company first,
-- with SELECT set_config('app.tenant_id', '<org>', true), or a role without
-- BYPASSRLS changes nothing.
DO $$
DECLARE t record;
BEGIN
  FOR t IN
    SELECT c.table_schema, c.table_name
    FROM information_schema.columns c
    JOIN information_schema.tables tb ON tb.table_schema = c.table_schema AND tb.table_name = c.table_name
    WHERE c.table_schema IN ('public', 'staging') AND c.column_name = 'org_id' AND tb.table_type = 'BASE TABLE'
  LOOP
    EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', t.table_schema, t.table_name);
    EXECUTE format('ALTER TABLE %I.%I FORCE ROW LEVEL SECURITY', t.table_schema, t.table_name);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I.%I FOR ALL TO PUBLIC '
      'USING (org_id = current_setting(''app.tenant_id'', true)) '
      'WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      t.table_schema, t.table_name);
  END LOOP;
END
$$;

-- migrate:down

DO $$
DECLARE t record;
BEGIN
  FOR t IN SELECT schemaname, tablename FROM pg_policies WHERE policyname = 'tenant_isolation' LOOP
    EXECUTE format('DROP POLICY tenant_isolation ON %I.%I', t.schemaname, t.tablename);
    EXECUTE format('ALTER TABLE %I.%I NO FORCE ROW LEVEL SECURITY', t.schemaname, t.tablename);
    EXECUTE format('ALTER TABLE %I.%I DISABLE ROW LEVEL SECURITY', t.schemaname, t.tablename);
  END LOOP;
END
$$;
