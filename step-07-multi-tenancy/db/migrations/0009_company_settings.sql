-- migrate:up

-- Each company's own settings (README instruction 5): the currency its
-- amounts are in, the month its fiscal year starts and the order total it
-- counts as a large sale. One row per company; a company with no row uses
-- the defaults in src/company.ts.
--
-- Business data, so it lives in Neon under the same guard as every other
-- business table. Like every migration it runs on every tenant database
-- (npm run migrate:all), so an enterprise company's settings stay in its own
-- database. src/company.ts caches a company's row in Workers KV under
-- org:<orgId>:settings and clears that entry on every update.
CREATE TABLE company_settings (
  org_id             text PRIMARY KEY,
  currency           text NOT NULL CHECK (currency IN ('PKR', 'USD', 'EUR', 'GBP', 'AED', 'SAR')),
  fiscal_year_start  smallint NOT NULL CHECK (fiscal_year_start BETWEEN 1 AND 12),
  sales_threshold    numeric(12, 2) NOT NULL CHECK (sales_threshold >= 0),
  -- Who last changed them, and when: an ID, never a name or email.
  updated_by         text NOT NULL,
  updated_at         timestamptz NOT NULL DEFAULT now()
);

-- The same guard as migration 0007: Postgres itself keeps each company to
-- its own row, for reads and writes, the owner included.
ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_settings FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The connector reads and saves settings, but never deletes them, and no
-- one truncates them (see migration 0006).
GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_connector;
DO $$
BEGIN
  EXECUTE format('REVOKE TRUNCATE ON company_settings FROM %I', (SELECT tableowner FROM pg_tables WHERE schemaname = 'public' AND tablename = 'company_settings'));
END
$$;

-- migrate:down

DROP TABLE company_settings;
