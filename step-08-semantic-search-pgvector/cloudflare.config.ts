import { bindings, defineConfig } from "cf/config";
// Imported with the cf-worker attribute (not given as a path) so the generated
// types know the Worker's real exports, e.g. exports.default in the tests.
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

// The Worker's settings, read by `cf dev`, `cf deploy`, `cf workers types` and
// the tests (vitest.config.ts). Converted from step 7's wrangler.jsonc with
// `cf migrate`.
export default defineConfig({
	worker: {
		name: "learn-mcp-step-08",
		// No nodejs_compat flag: Node.js compatibility is on by default from 2026-08-04.
		compatibilityDate: "2026-12-12",
		entrypoint,
		// No preview URLs: each uploaded version would get its own public address
		// using the live database, KV and secret, before anyone reviewed it.
		previewUrls: false,
		observability: {
			enabled: true,
		},
		env: {
			// Signs sessions and encrypts the token-signing keys. Only its name is here:
			// the deployed value is set with `cf workers secrets update BETTER_AUTH_SECRET`
			// (run in your own terminal), the local one is in .dev.vars.
			BETTER_AUTH_SECRET: bindings.secret(),
			// The server's public address, used by Better Auth for its issuer and
			// redirects. .dev.vars overrides it with http://localhost:8787 locally.
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-08.hausofagents.workers.dev"),
			// Better Auth's database: users, sessions, companies and OAuth clients.
			// D1 holds auth data only; business data goes to Neon. Step 8 has its own
			// database, so step 7's sign-ins are never touched. Schema changes are
			// numbered SQL files in migrations/, applied by database ID (not name),
			// local first: `cf d1 migrations apply <id> --dir migrations --local`,
			// then the same without --local for the deployed database.
			DB: bindings.d1({
				name: "learn-mcp-step-08-auth",
				id: "2c658ee5-92e9-4b6b-b944-cf30ddab6efc",
			}),
			// Hyperdrive: a pool of connections to the Neon step-08 branch (production),
			// logged in as the connector role (db/migrations/0006), never the owner.
			// Created with `cf hyperdrive create learn-mcp-step-08 --caching-disabled`
			// (the connection string holds a password, so you run that one yourself).
			// To change the connector's password, see .env.example.
			// Caching is off because the cache can't see the company set in each
			// transaction (src/db.ts). Locally, `cf dev` connects straight to
			// step-08-dev instead, using
			// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE from .env.
			HYPERDRIVE: bindings.hyperdrive({
				id: "c17b5a93b7ef4dd0a631583380bb015c",
			}),
			// The enterprise retailer's own database (TENANCY.md), a separate Neon
			// project (stockroom-retailer, branches step-08 and step-08-dev), with the
			// same migrations and its own connector password. Created the same way, as
			// learn-mcp-step-08-retailer. A company uses it only when its row in the
			// tenants table names it (db/migrations/0008); src/db.ts is the only code
			// that does. Locally it is
			// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_RETAILER from .env.
			// Each further enterprise company adds one binding named HYPERDRIVE_<NAME>.
			HYPERDRIVE_RETAILER: bindings.hyperdrive({
				id: "5cb540af6eef4112a77ab0139fd8be03",
			}),
			// Workers KV: a cache in front of Neon for each company's settings
			// (src/company.ts). Every key is built by tenantKey() in src/tenant.ts, so
			// it starts with org:<orgId>: and two companies never share an entry.
			// Neon stays the source of truth: an update writes Neon, then deletes the
			// cached entry. Namespace learn-mcp-step-08-cache; no other step uses it.
			// Workers AI, for embeddings (src/search.ts): @cf/baai/bge-m3, 1,024
			// numbers per text. Billed per use, with a daily free allowance.
			AI: bindings.ai(),
			// Which embedder the tools use: "workers-ai" (bge-m3, here and in
			// production) or "test" (the test embedder in src/embeddings.ts,
			// which the tests set in vitest.config.ts so they need no network).
			EMBEDDINGS: bindings.text("workers-ai"),
			CACHE: bindings.kv({
				id: "0df77d68475f488d9b8a4dc4e7b36d4d",
			}),
		},
	},
});
