import { execFileSync } from "node:child_process";
import { join } from "node:path";
import pg from "pg";

/**
 * Runs once per `npm test`, in Node, before any test file. Each run owns two
 * brand-new databases in the local Postgres (vitest.config.ts picks their
 * names and hands their URLs to the Worker): the shared database, and a
 * dedicated one standing in for the retailer's own Neon database. Both are
 * created and migrated from nothing by dbmate, the same tool
 * `npm run migrate:all` uses. So the tests run real SQL against the real
 * schema, and also prove the migrations apply cleanly to an empty database.
 * Both are dropped when the run ends.
 */
export default async function setup() {
  const urls = [process.env.TEST_DATABASE_URL!, process.env.TEST_RETAILER_DATABASE_URL!];
  for (const url of urls) {
    dbmate(url, "create");
    dbmate(url, "up");
  }
  await allowConnectorLogin(urls[0]!);
  return () => {
    for (const url of urls) dbmate(url, "drop");
  };
}

/**
 * Migration 0006 creates the connector role without a password (a migration
 * is committed). Here it gets the throwaway test password vitest.config.ts
 * gave the Worker's Hyperdrive bindings, on the local test server only, the
 * way you do by hand on a Neon branch (.env.example). A role belongs to the
 * whole server, so once covers both databases.
 */
async function allowConnectorLogin(url: string): Promise<void> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(`ALTER ROLE stockroom_connector WITH LOGIN PASSWORD ${client.escapeLiteral(process.env.TEST_CONNECTOR_PASSWORD!)}`);
  } finally {
    await client.end();
  }
}

/** Runs one dbmate command against `url`, with Node itself, so no shell is involved. */
function dbmate(url: string, command: string): void {
  const cli = join(import.meta.dirname, "..", "..", "node_modules", "dbmate", "dist", "cli.js");
  try {
    execFileSync(process.execPath, [cli, "--no-dump-schema", command], {
      env: { ...process.env, DATABASE_URL: url },
      stdio: "pipe",
    });
  } catch (error) {
    const output = String((error as { stderr?: Buffer }).stderr ?? error);
    const hint = output.includes("refused") ? " Start Docker Desktop, then run `npm run db:up`." : "";
    throw new Error(`dbmate ${command} failed on a test database: ${output.trim()}${hint}`);
  }
}
