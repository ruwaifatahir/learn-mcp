import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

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
          // The auth tables; test/mcp.ts applies them to the test D1 database.
          TEST_MIGRATIONS: await readD1Migrations("./migrations"),
        },
      },
    }),
  ],
  // The first test in each file also loads Better Auth into the Workers
  // runtime, which takes about 5 seconds: more than Vitest's default limit.
  test: { testTimeout: 20_000 },
});
