import { execFileSync } from "node:child_process";
import { join } from "node:path";
import pg from "pg";

/**
 * Applies every pending migration in db/migrations to every tenant database,
 * in one run (book lesson 19.6), so a dedicated database never falls behind
 * the shared one.
 *
 *   npm run migrate:all
 *
 * The databases, as owner connection strings (direct endpoint, not -pooler):
 *   DATABASE_URL                     the shared database
 *   DATABASE_URL_<BINDING>           each dedicated database, named after its
 *                                    Hyperdrive binding, such as
 *                                    DATABASE_URL_HYPERDRIVE_RETAILER
 * They come from .env for your dev branches; for production, set them for
 * one command instead (.env.example).
 *
 * The shared database goes first, because it holds the tenants table. Then the
 * script checks that every binding the tenants table names has a URL here,
 * and stops if one is missing: a company's database must never be skipped.
 */

/** Runs `dbmate up` on one database. Returns dbmate's output; throws if it fails. */
export function migrate(url: string): string {
  const cli = join(import.meta.dirname, "..", "node_modules", "dbmate", "dist", "cli.js");
  try {
    return execFileSync(process.execPath, [cli, "--no-dump-schema", "--migration-lock", "up"], {
      env: { ...process.env, DATABASE_URL: url },
      cwd: join(import.meta.dirname, ".."),
      stdio: "pipe",
    }).toString();
  } catch (error) {
    throw new Error(String((error as { stderr?: Buffer }).stderr ?? error).trim());
  }
}

/** The Hyperdrive bindings of every enterprise company, read from the shared database as its owner. */
export async function dedicatedBindings(sharedUrl: string): Promise<string[]> {
  const client = new pg.Client({ connectionString: sharedUrl });
  client.on("error", () => {}); // a dropped connection fails the query below
  await client.connect();
  try {
    // The owner reads every company's row: neondb_owner (and a local
    // superuser) skips row-level security, which is what this check needs.
    const { rows } = await client.query<{ database: string }>("SELECT DISTINCT database FROM tenants WHERE database IS NOT NULL ORDER BY 1");
    return rows.map((row) => row.database);
  } finally {
    await client.end();
  }
}

// ---- run from the command line ---------------------------------------------------
if (process.argv[1]?.replace(/\\/g, "/").endsWith("scripts/migrate-all.ts")) {
  const shared = process.env.DATABASE_URL;
  if (!shared?.startsWith("postgres")) {
    console.error("DATABASE_URL (the shared database's owner) is missing. See .env.example.");
    process.exit(1);
  }
  // Only the host and database are ever printed, never a password.
  const where = (url: string) => `${new URL(url).host}${new URL(url).pathname}`;
  let failed = false;

  try {
    console.log(`shared (${where(shared)})\n${migrate(shared)}`);

    const dedicated = Object.entries(process.env)
      .filter(([name, url]) => name.startsWith("DATABASE_URL_HYPERDRIVE_") && url)
      .map(([name, url]) => ({ binding: name.slice("DATABASE_URL_".length), url: url! }));

    const missing = (await dedicatedBindings(shared)).filter((binding) => !dedicated.some((d) => d.binding === binding));
    if (missing.length) {
      throw new Error(`The tenants table names ${missing.join(", ")}, with no DATABASE_URL_<binding> set for it. Nothing more was migrated.`);
    }

    // Each dedicated database, even if an earlier one failed, so one bad
    // database doesn't hold the others back; the run still fails at the end.
    for (const { binding, url } of dedicated) {
      try {
        console.log(`${binding} (${where(url)})\n${migrate(url)}`);
      } catch (error) {
        failed = true;
        console.error(`${binding} (${where(url)}) failed:\n${error instanceof Error ? error.message : String(error)}`);
      }
    }
  } catch (error) {
    failed = true;
    console.error(error instanceof Error ? error.message : String(error));
  }
  process.exitCode = failed ? 1 : 0;
}
