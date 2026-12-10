// Bindings that exist only in tests (vitest.config.ts), never in wrangler.jsonc,
// so `wrangler types` doesn't know them.
declare namespace Cloudflare {
  interface Env {
    /** The owner of this run's throwaway test database, for fixtures only. */
    TEST_OWNER_DATABASE_URL: string;
  }
}
