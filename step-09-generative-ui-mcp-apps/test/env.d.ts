// Bindings that exist only in tests (vitest.config.ts), never in cloudflare.config.ts,
// so `cf workers types` doesn't know them.
declare namespace Cloudflare {
  interface Env {
    /** The owner of this run's throwaway shared database, for fixtures only. */
    TEST_OWNER_DATABASE_URL: string;
    /** The owner of this run's throwaway retailer database, for fixtures only. */
    TEST_RETAILER_OWNER_DATABASE_URL: string;
  }
}
