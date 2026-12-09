import { env } from "cloudflare:workers";
import { Client } from "pg";

/**
 * The business database: Neon Postgres, reached with node-postgres (pg).
 * D1 still holds auth data only (src/auth.ts).
 *
 * Opens one connection, runs `work` with it, and always closes it. One
 * connection per call is simple and safe on Workers, where nothing may be
 * kept between requests; it costs a new TCP and TLS handshake each time,
 * which step 6 removes by putting Hyperdrive (a connection pool) in front.
 *
 * Always pass values as parameters (`$1`, `$2`) and never build SQL by
 * joining strings, so a value can never be run as SQL.
 *
 * Every tool in this step only reads, so `work` runs in a READ ONLY
 * transaction: Postgres itself refuses any write, whatever the SQL says.
 * The timeouts stop a slow connection or query from holding the request
 * open; the tool then reports the failure (guard() in tools.ts).
 */
export async function withDb<T>(work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: env.DATABASE_URL, connectionTimeoutMillis: 10_000 });
  // Without a listener, a connection that drops while idle emits an "error"
  // event nobody handles, which crashes the request. Log it instead; the
  // query that was waiting on it still fails, and guard() reports that.
  client.on("error", (error) => console.error(JSON.stringify({ event: "db_connection_error", error: String(error) })));
  await client.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query("SET LOCAL statement_timeout = '10s'");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } finally {
    // On an error there is no COMMIT: closing the connection discards the
    // transaction, and it held no changes anyway.
    await client.end();
  }
}
