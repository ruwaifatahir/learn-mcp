import { env } from "cloudflare:workers";
import { Client } from "pg";
import type { TenantContext } from "./tenant";

/**
 * The business database: Neon Postgres, reached through Cloudflare Hyperdrive
 * with node-postgres (pg). D1 still holds auth data only (src/auth.ts).
 *
 * This is the only place that opens a connection to Neon, and every tool
 * goes through forTenant. That gives one place to get the company right
 * (book lessons 19.9 and 19.17), and one place that knows where each
 * company's data lives (the tenant router, TENANCY.md):
 *   - shared-tier companies: the shared database, binding HYPERDRIVE;
 *   - an enterprise company: its own Neon database, through its own binding
 *     (such as HYPERDRIVE_RETAILER), named in the shared database's tenants table.
 * Tools never know which one they got: every tenant database has the same
 * tables (the same migrations), and forTenant sets the company the same way
 * in both, so row-level security applies in a dedicated database too.
 *
 * Hyperdrive keeps a pool of open connections to Neon near the database, so a
 * tool call no longer pays a new TCP and TLS handshake to Neon each time. Its
 * pool works in transaction mode: this call holds one pooled connection only
 * from BEGIN to COMMIT, then another Worker request may use it. Its query
 * cache is off for every config (`wrangler hyperdrive create
 * --caching-disabled`): the cache matches a query by its SQL and values and
 * never sees the company set below, so it could hand company A's cached rows
 * to company B.
 *
 * Every binding's connection string logs in as the connector role
 * (db/migrations/0006): it can read and write business rows, can't change the
 * schema, and can't skip row-level security.
 */

export interface TenantOptions {
  /** Most tools only read: then Postgres itself refuses any write, whatever the SQL says. */
  readOnly?: boolean;
}

/**
 * Where a company's data lives, from its row in the shared database's tenants
 * table (db/migrations/0008). No row means shared-tier. Called once per
 * request by src/tenant.ts; the answer travels in the TenantContext.
 */
export async function findTenantDatabase(orgId: string): Promise<Pick<TenantContext, "tier" | "database">> {
  const client = await connect(env.HYPERDRIVE, orgId);
  try {
    await client.query("BEGIN READ ONLY");
    // The tenants table has row-level security too: set the company first.
    await client.query("SELECT set_config('app.tenant_id', $1, true), set_config('statement_timeout', '5s', true)", [orgId]);
    const { rows } = await client.query<{ tier: "shared" | "enterprise"; database: string | null }>(
      "SELECT tier, database FROM tenants WHERE org_id = $1",
      [orgId],
    );
    await client.query("COMMIT");
    return rows[0] ?? { tier: "shared", database: null };
  } finally {
    await client.end();
  }
}

/**
 * Runs `work` in one transaction for the caller's company, on the company's
 * own database, and always releases the connection.
 *
 * The company comes only from `tenant`, which src/tenant.ts resolved from the
 * verified token: never from a tool's arguments. It is set with
 * `set_config(..., true)`, which lasts for this transaction only, so it dies
 * at COMMIT or ROLLBACK and can't leak to the next request that gets this
 * pooled connection. A query run without it sees no rows (fails closed).
 *
 * Always pass values as parameters (`$1`, `$2`) and never build SQL by
 * joining strings, so a value can never be run as SQL.
 */
export async function forTenant<T>(tenant: TenantContext, work: (client: Client) => Promise<T>, options: TenantOptions = {}): Promise<T> {
  const { readOnly = true } = options;
  // The tenant router: the shared database, or the company's own.
  const hyperdrive = tenant.tier === "enterprise" ? dedicatedBinding(tenant.database) : env.HYPERDRIVE;
  const client = await connect(hyperdrive, tenant.orgId, tenant);
  try {
    await client.query(readOnly ? "BEGIN READ ONLY" : "BEGIN");
    // The company and a 5 second limit per query, both for this transaction only.
    await client.query("SELECT set_config('app.tenant_id', $1, true), set_config('statement_timeout', '5s', true)", [tenant.orgId]);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    // Undo everything this call wrote. If the connection itself broke, the
    // ROLLBACK fails too, and closing the connection below discards the work.
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}

/**
 * The Hyperdrive binding named in a company's tenants row. If the Worker has
 * no such binding, the call fails (and guard() turns that into a recoverable
 * error): it never falls back to the shared database, where this company's
 * data isn't, and an empty answer would look like a real one.
 */
function dedicatedBinding(name: string | null): Hyperdrive {
  const binding = name ? (env as unknown as Record<string, Partial<Hyperdrive> | undefined>)[name] : undefined;
  if (!name || typeof binding?.connectionString !== "string") {
    throw new Error(`No Hyperdrive binding "${name}" for this enterprise company. Add it to wrangler.jsonc.`);
  }
  return binding as Hyperdrive;
}

/** Opens a connection through `hyperdrive`, with a time limit and an error listener. */
async function connect(hyperdrive: Hyperdrive, orgId: string, tenant?: TenantContext): Promise<Client> {
  // A time limit on connecting; the query limit is set with the company.
  // Either failure becomes a recoverable tool error (guard() in tools.ts).
  const client = new Client({ connectionString: hyperdrive.connectionString, connectionTimeoutMillis: 10_000 });
  // Without a listener, a connection that drops while idle emits an "error"
  // event nobody handles, which crashes the request. Log it (no data, only
  // the error); the query waiting on it still fails, and guard() reports that.
  client.on("error", (error) =>
    console.error(JSON.stringify({ event: "db_connection_error", orgId, userId: tenant?.userId, requestId: tenant?.requestId, error: String(error) })),
  );
  await client.connect();
  return client;
}
