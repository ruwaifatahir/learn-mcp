import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// This run's own database in the local test Postgres (compose.yaml). The
// name is new for every run; test/setup/global-setup.ts creates and migrates it
// with dbmate, and drops it when the run ends. sslmode=disable because the
// local Postgres has no TLS, and dbmate would otherwise insist on it.
const testDatabase = `test_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const testDatabaseUrl = `postgres://postgres:postgres@localhost:54329/${testDatabase}?sslmode=disable`;
process.env.TEST_DATABASE_URL = testDatabaseUrl;
// A second database for this run, standing in for the retailer's own Neon
// database (the HYPERDRIVE_RETAILER binding), so the tenant router is tested
// against two real databases.
const retailerDatabase = `${testDatabase}_retailer`;
const retailerDatabaseUrl = `postgres://postgres:postgres@localhost:54329/${retailerDatabase}?sslmode=disable`;
process.env.TEST_RETAILER_DATABASE_URL = retailerDatabaseUrl;

// The Worker reaches that database only through its HYPERDRIVE binding, as the
// connector role, exactly as in production. Not as postgres: a superuser
// skips row-level security, so tests run as it would prove nothing.
// global-setup.ts gives the role this throwaway password on the local server.
// 127.0.0.1, not localhost: the local Hyperdrive proxy tries IPv6 (::1) first,
// where Docker isn't listening, and every connection then waits 2 seconds.
process.env.TEST_CONNECTOR_PASSWORD = "connector-test-only";
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE =
  `postgres://stockroom_connector:${process.env.TEST_CONNECTOR_PASSWORD}@127.0.0.1:54329/${testDatabase}?sslmode=disable`;
process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_RETAILER =
  `postgres://stockroom_connector:${process.env.TEST_CONNECTOR_PASSWORD}@127.0.0.1:54329/${retailerDatabase}?sslmode=disable`;

// Runs the tests inside the Workers runtime (workerd), using the same
// cloudflare.config.ts as `cf dev` and `cf deploy`.
export default defineConfig({
  plugins: [
    cloudflareTest({
      config: true,
      // No remote bindings: the AI binding would call Workers AI over the
      // network and need a Cloudflare login. The tests use the test embedder.
      remoteBindings: false,
      miniflare: {
        bindings: {
          // Fixed values, so tests don't depend on anyone's .dev.vars.
          BETTER_AUTH_URL: "http://localhost:8787",
          BETTER_AUTH_SECRET: "test-secret-for-vitest-only-not-used-anywhere-else",
          // The test embedder (src/embeddings.ts): same text, same numbers, no network.
          EMBEDDINGS: "test",
          // The owner of this run's throwaway database, for test fixtures only
          // (loading demo data, checking rows by hand). Never your Neon branch,
          // and the Worker's own code never reads it.
          TEST_OWNER_DATABASE_URL: testDatabaseUrl,
          // The same, for the retailer's stand-in database.
          TEST_RETAILER_OWNER_DATABASE_URL: retailerDatabaseUrl,
          // The auth tables; test/setup/mcp.ts applies them to the test D1 database.
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
        },
      },
    }),
  ],
  // The same single copy of Zod as vite.config.ts (see the comment there).
  resolve: {
    alias: [{ find: /^zod\/v4$/, replacement: "zod" }],
  },
  test: {
    globalSetup: ["./test/setup/global-setup.ts"],
    // The first test in each file also loads Better Auth into the Workers
    // runtime, which takes about 5 seconds: more than Vitest's default limit.
    testTimeout: 20_000,
  },
});
