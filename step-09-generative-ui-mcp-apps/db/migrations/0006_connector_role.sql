-- migrate:up

-- Two roles (book lesson 19.8):
-- - The owner (neondb_owner on Neon) runs these migrations and owns the tables.
-- - The connector, stockroom_connector, is the only role the Worker connects
--   as, through Hyperdrive. It can read and write business rows and nothing
--   else: no schema changes, no TRUNCATE, and no way to skip row-level security.
--
-- Made here in SQL, not in the Neon console: a role made in the console, API
-- or CLI joins neon_superuser and gets BYPASSRLS, which skips every policy.
-- test/db/roles.test.ts fails if the connector ever has BYPASSRLS.
--
-- NOLOGIN for now: a migration is committed, so it can't hold a password.
-- You give the role LOGIN and a password by hand, on one branch at a time,
-- so dev and production never share one (steps in .env.example).
--
-- Roles belong to the whole Postgres server, not to one database, and the
-- tests make a new database on the same server for every run, so the role
-- is only created if it isn't there yet.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'stockroom_connector') THEN
    CREATE ROLE stockroom_connector NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  END IF;
END
$$;

-- Reach the two schemas. USAGE lets it name what is inside them; it can't
-- create anything there (Postgres 15+ gives PUBLIC no CREATE on public).
GRANT USAGE ON SCHEMA public, staging TO stockroom_connector;

-- The business tables the tools read and write. Granted table by table, so a
-- new table stays closed to the server until a migration grants it on purpose.
GRANT SELECT, INSERT, UPDATE, DELETE
  ON categories, customers, products, orders, order_items
  TO stockroom_connector;

-- The old flat sheet: compare_designs only reads it.
GRANT SELECT ON staging.flat_sales TO stockroom_connector;

-- Row-level security doesn't apply to TRUNCATE (book lesson 19.10), so no
-- role keeps that right, not even the owner: a TRUNCATE empties the table for
-- every company at once. The owner gets its own rights implicitly, so they
-- are revoked by name from each table's owner.
DO $$
DECLARE t record;
BEGIN
  FOR t IN SELECT schemaname, tablename, tableowner FROM pg_tables WHERE schemaname IN ('public', 'staging') AND tablename <> 'schema_migrations' LOOP
    EXECUTE format('REVOKE TRUNCATE ON %I.%I FROM %I', t.schemaname, t.tablename, t.tableowner);
  END LOOP;
END
$$;

-- migrate:down

DO $$
DECLARE t record;
BEGIN
  FOR t IN SELECT schemaname, tablename, tableowner FROM pg_tables WHERE schemaname IN ('public', 'staging') AND tablename <> 'schema_migrations' LOOP
    EXECUTE format('GRANT TRUNCATE ON %I.%I TO %I', t.schemaname, t.tablename, t.tableowner);
  END LOOP;
END
$$;

REVOKE ALL ON staging.flat_sales FROM stockroom_connector;
REVOKE ALL ON categories, customers, products, orders, order_items FROM stockroom_connector;
REVOKE USAGE ON SCHEMA public, staging FROM stockroom_connector;
-- The role itself is left in place: other databases on the same server (the
-- test runs) may still use it. Drop it by hand on a branch if you need to.
