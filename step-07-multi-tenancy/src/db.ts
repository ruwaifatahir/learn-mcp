import { env } from "cloudflare:workers";
import { Client } from "pg";
import type { Caller } from "./auth";

/**
 * The business database: Neon Postgres, reached through Cloudflare Hyperdrive
 * with node-postgres (pg). D1 still holds auth data only (src/auth.ts).
 *
 * This is the only place that opens a connection to Neon, and every tool
 * goes through forTenant. That gives one place to get the company right
 * (book lessons 19.9 and 19.17).
 *
 * Hyperdrive keeps a pool of open connections to Neon near the database, so a
 * tool call no longer pays a new TCP and TLS handshake to Neon each time. Its
 * pool works in transaction mode: this call holds one pooled connection only
 * from BEGIN to COMMIT, then another Worker request may use it. Its query
 * cache is off for this database (`wrangler hyperdrive create
 * --caching-disabled`): the cache matches a query by its SQL and values and
 * never sees the company set below, so it could hand company A's cached rows
 * to company B.
 *
 * The binding's connection string logs in as the connector role
 * (db/migrations/0006): it can read and write business rows, can't change the
 * schema, and can't skip row-level security.
 */

export interface TenantOptions {
  /** Most tools only read: then Postgres itself refuses any write, whatever the SQL says. */
  readOnly?: boolean;
}

/**
 * Runs `work` in one transaction for the caller's company, and always
 * releases the connection.
 *
 * The company comes only from `caller`, which src/index.ts built from the
 * verified token: never from a tool's arguments. It is set with
 * `set_config(..., true)`, which lasts for this transaction only, so it dies
 * at COMMIT or ROLLBACK and can't leak to the next request that gets this
 * pooled connection. A query run without it sees no rows (fails closed).
 *
 * Always pass values as parameters (`$1`, `$2`) and never build SQL by
 * joining strings, so a value can never be run as SQL.
 */
export async function forTenant<T>(caller: Caller, work: (client: Client) => Promise<T>, options: TenantOptions = {}): Promise<T> {
  const { readOnly = true } = options;
  // A time limit on connecting; the query limit is set with the company below.
  // Either failure becomes a recoverable tool error (guard() in tools.ts).
  const client = new Client({ connectionString: env.HYPERDRIVE.connectionString, connectionTimeoutMillis: 10_000 });
  // Without a listener, a connection that drops while idle emits an "error"
  // event nobody handles, which crashes the request. Log it (no data, only
  // the error); the query waiting on it still fails, and guard() reports that.
  client.on("error", (error) => console.error(JSON.stringify({ event: "db_connection_error", orgId: caller.orgId, error: String(error) })));
  await client.connect();
  try {
    await client.query(readOnly ? "BEGIN READ ONLY" : "BEGIN");
    // The company and a 5 second limit per query, both for this transaction only.
    await client.query("SELECT set_config('app.tenant_id', $1, true), set_config('statement_timeout', '5s', true)", [caller.orgId]);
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
