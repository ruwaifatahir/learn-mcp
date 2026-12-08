import { execFileSync } from "node:child_process";
import { join } from "node:path";

/**
 * Runs once per `npm test`, in Node, before any test file. Each run owns a
 * brand-new database in the local Postgres (vitest.config.ts picks its name
 * and hands its URL to the Worker), created and migrated from nothing by
 * dbmate, the same tool `npm run migrate` uses. So the tests run real SQL
 * against the real schema, and also prove the migrations apply cleanly to
 * an empty database. The database is dropped when the run ends.
 */
export default function setup() {
  const url = process.env.TEST_DATABASE_URL!;
  dbmate(url, "create");
  dbmate(url, "up");
  return () => dbmate(url, "drop");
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
    throw new Error(`dbmate ${command} failed on the test database: ${output.trim()}${hint}`);
  }
}
