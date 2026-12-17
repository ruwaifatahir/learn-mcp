import { env } from "cloudflare:workers";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The role check (book lessons 19.8 and 19.10): reads the rights of the role
// the Worker connects as, straight from Postgres's catalog, after every
// migration has run. If a migration ever gives the connector a way around
// row-level security or the schema, this fails the build.

const CONNECTOR = "stockroom_connector";
const BUSINESS_TABLES = ["categories", "customers", "products", "orders", "order_items"];

let client: pg.Client;

beforeAll(async () => {
  client = new pg.Client({ connectionString: env.TEST_OWNER_DATABASE_URL });
  client.on("error", () => {}); // see src/db.ts
  await client.connect();
});

afterAll(async () => {
  await client.end();
});

describe("the connector role", () => {
  it("can't skip row-level security, and has no other special power", async () => {
    const { rows } = await client.query(
      `SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolreplication
       FROM pg_roles WHERE rolname = $1`,
      [CONNECTOR],
    );
    // rolbypassrls is the one that matters most: true would skip every policy.
    expect(rows).toEqual([{ rolsuper: false, rolbypassrls: false, rolcreaterole: false, rolcreatedb: false, rolreplication: false }]);
  });

  it("belongs to no other role, so it inherits nothing (a console-made Neon role would be in neon_superuser)", async () => {
    const { rows } = await client.query(
      `SELECT g.rolname FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = $1`,
      [CONNECTOR],
    );
    expect(rows).toEqual([]);
  });

  it("can read and write every business table, and do nothing more to it", async () => {
    for (const table of BUSINESS_TABLES) {
      const { rows } = await client.query(
        `SELECT has_table_privilege($1, $2, 'SELECT') AS select,
                has_table_privilege($1, $2, 'INSERT') AS insert,
                has_table_privilege($1, $2, 'UPDATE') AS update,
                has_table_privilege($1, $2, 'DELETE') AS delete,
                has_table_privilege($1, $2, 'TRUNCATE') AS truncate,
                has_table_privilege($1, $2, 'REFERENCES') AS references,
                has_table_privilege($1, $2, 'TRIGGER') AS trigger`,
        [CONNECTOR, `public.${table}`],
      );
      expect(rows[0], table).toEqual({ select: true, insert: true, update: true, delete: true, truncate: false, references: false, trigger: false });
    }
  });

  it("may only read the old flat sheet, and none of the other staging tables", async () => {
    const { rows } = await client.query<{ table: string; select: boolean; write: boolean }>(
      `SELECT schemaname || '.' || tablename AS table,
              has_table_privilege($1, format('%I.%I', schemaname, tablename), 'SELECT') AS select,
              has_table_privilege($1, format('%I.%I', schemaname, tablename), 'INSERT, UPDATE, DELETE, TRUNCATE') AS write
       FROM pg_tables WHERE schemaname = 'staging' ORDER BY 1`,
      [CONNECTOR],
    );
    for (const row of rows) {
      expect(row, row.table).toEqual({ table: row.table, select: row.table === "staging.flat_sales", write: false });
    }
  });

  it("can't create anything in either schema", async () => {
    const { rows } = await client.query(
      `SELECT has_schema_privilege($1, 'public', 'CREATE') AS public, has_schema_privilege($1, 'staging', 'CREATE') AS staging`,
      [CONNECTOR],
    );
    expect(rows).toEqual([{ public: false, staging: false }]);
  });
});

describe("row-level security (db/migrations/0007)", () => {
  // Every table that has an org_id, in either schema.
  const tenantTables = `SELECT c.oid, n.nspname || '.' || c.relname AS table
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname IN ('public', 'staging') AND c.relkind = 'r'
      AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped)`;
  const COMPANY_TEST = "(org_id = current_setting('app.tenant_id'::text, true))";

  it("is on, and forced (so it applies to the owner too), on every table with an org_id", async () => {
    const { rows } = await client.query(
      `SELECT t.table, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced FROM (${tenantTables}) t JOIN pg_class c ON c.oid = t.oid ORDER BY 1`,
    );
    // The five business tables, the five staging tables, tenants (migration
    // 0008), company_settings (migration 0009), and policy_documents and
    // policy_passages (migration 0010).
    expect(rows).toHaveLength(14);
    for (const row of rows) expect(row, row.table).toEqual({ table: row.table, enabled: true, forced: true });
  });

  it("has one policy per table, for every role and command, checking reads and writes against the company", async () => {
    const { rows } = await client.query(
      `SELECT t.table, count(p.*)::int AS policies,
              min(p.roles::text) AS roles, min(p.cmd) AS cmd, min(p.permissive) AS permissive,
              min(p.qual) AS using, min(p.with_check) AS with_check
       FROM (${tenantTables}) t
       LEFT JOIN pg_policies p ON p.schemaname || '.' || p.tablename = t.table
       GROUP BY t.table ORDER BY 1`,
    );
    for (const row of rows) {
      // One policy only: a second, permissive one would be OR-ed with it and
      // could let rows through. WITH CHECK is the same test as USING, never
      // `true`, which would let a query write rows for another company.
      expect(row, row.table).toEqual({
        table: row.table, policies: 1, roles: "{public}", cmd: "ALL", permissive: "PERMISSIVE",
        using: COMPANY_TEST, with_check: COMPANY_TEST,
      });
    }
  });

  it("has the company in every key of every table the connector can write", async () => {
    // Key checks skip row-level security: a duplicate key error would say a
    // row exists even if it is another company's. With org_id in every key,
    // one company's rows can never clash with another's.
    const { rows } = await client.query(
      `SELECT k.conrelid::regclass::text AS table, k.conname AS key
       FROM pg_constraint k JOIN pg_namespace n ON n.oid = k.connamespace
       WHERE n.nspname IN ('public', 'staging') AND k.contype IN ('p', 'u', 'f')
         AND has_table_privilege($1, k.conrelid, 'INSERT, UPDATE')
         AND NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = k.conrelid AND a.attnum = ANY (k.conkey) AND a.attname = 'org_id')`,
      [CONNECTOR],
    );
    expect(rows).toEqual([]);
  });
});

describe("no way around row-level security for the connector (book lesson 19.10)", () => {
  // Postgres's own catalog schemas are left out: they hold no business rows.
  const userSchemas = "n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%'";

  it("can't run any SECURITY DEFINER function, which would run as its owner", async () => {
    const { rows } = await client.query(
      `SELECT p.oid::regprocedure::text AS function FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE ${userSchemas} AND p.prosecdef AND has_function_privilege($1, p.oid, 'EXECUTE')`,
      [CONNECTOR],
    );
    expect(rows).toEqual([]);
  });

  it("can't read a view that runs as its owner (not security_invoker), or a materialized view", async () => {
    // A view's query runs as the view's owner unless it is security_invoker,
    // so the owner's rights (or BYPASSRLS) decide what it shows. A
    // materialized view is a stored copy, and policies don't apply to it.
    const { rows } = await client.query(
      `SELECT c.oid::regclass::text AS view, c.relkind AS kind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE ${userSchemas} AND has_table_privilege($1, c.oid, 'SELECT')
         AND (c.relkind = 'm' OR (c.relkind = 'v' AND NOT coalesce(array_to_string(c.reloptions, ',') ~ 'security_invoker=(true|on|1)', false)))`,
      [CONNECTOR],
    );
    expect(rows).toEqual([]);
  });
});

describe("TRUNCATE, which row-level security doesn't cover", () => {
  it("is granted to no role on any table, not even the owner", async () => {
    // Read the grants themselves (aclexplode), so this also holds for the
    // owner. has_table_privilege can't show that here: the local test owner
    // is a superuser, which has every right whatever the grants say.
    const { rows } = await client.query(
      `SELECT n.nspname || '.' || c.relname AS table, pg_get_userbyid(a.grantee) AS grantee
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
       WHERE n.nspname IN ('public', 'staging') AND c.relkind = 'r' AND c.relname <> 'schema_migrations'
         AND a.privilege_type = 'TRUNCATE'`,
    );
    expect(rows).toEqual([]);
  });
});
