import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// This run's own database in the local test Postgres (compose.yaml). The
// name is new for every run; test/setup/global-setup.ts creates and migrates it
// with dbmate, and drops it when the run ends. sslmode=disable because the
// local Postgres has no TLS, and dbmate would otherwise insist on it.
const testDatabaseUrl = `postgres://postgres:postgres@localhost:54329/test_${Date.now()}_${Math.floor(Math.random() * 1e6)}?sslmode=disable`;
process.env.TEST_DATABASE_URL = testDatabaseUrl;

// Runs the tests inside the Workers runtime (workerd), using the same
// wrangler.jsonc as `wrangler dev` and `wrangler deploy`.
export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          // Fixed values, so tests don't depend on anyone's .dev.vars.
          BETTER_AUTH_URL: "http://localhost:8787",
          BETTER_AUTH_SECRET: "test-secret-for-vitest-only-not-used-anywhere-else",
          // Never your Neon branch: the throwaway database made for this run.
          DATABASE_URL: testDatabaseUrl,
          // The auth tables; test/setup/mcp.ts applies them to the test D1 database.
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
        },
      },
    }),
  ],
  test: {
    globalSetup: ["./test/setup/global-setup.ts"],
    // The first test in each file also loads Better Auth into the Workers
    // runtime, which takes about 5 seconds: more than Vitest's default limit.
    testTimeout: 20_000,
  },
});
