-- migrate:up

-- Which isolation tier each company is on (TENANCY.md): "shared" tables with
-- row-level security, or "enterprise", its own Neon database behind its own
-- Hyperdrive binding. src/db.ts reads a company's row to choose the database.
--
-- A company with no row is shared-tier, so a new sign-up needs nothing here.
-- Moving a company to its own database is an operator's job, done by the
-- owner (.env.example), never by the server: the connector can only read
-- this table, so no tool call can change a company's tier.
--
-- Like every migration, this runs on every tenant database (npm run
-- migrate:all), so the schemas never drift. Only the shared database's rows
-- are read; in a dedicated database the table stays empty.
CREATE TABLE tenants (
  org_id   text PRIMARY KEY,
  tier     text NOT NULL CHECK (tier IN ('shared', 'enterprise')),
  -- The Worker's Hyperdrive binding for the company's own database, such as
  -- HYPERDRIVE_RETAILER. Set only for enterprise companies.
  database text CHECK (database ~ '^HYPERDRIVE_[A-Z0-9_]+$'),
  CHECK ((tier = 'enterprise') = (database IS NOT NULL))
);

-- The same guard as every business table (migration 0007): the connector sees
-- only the row of the company set for its transaction.
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenants FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Read only, and no TRUNCATE for anyone (see migration 0006).
GRANT SELECT ON tenants TO stockroom_connector;
DO $$
BEGIN
  EXECUTE format('REVOKE TRUNCATE ON tenants FROM %I', (SELECT tableowner FROM pg_tables WHERE schemaname = 'public' AND tablename = 'tenants'));
END
$$;

-- migrate:down

DROP TABLE tenants;
