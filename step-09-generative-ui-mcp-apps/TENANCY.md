# Tenancy decision record

- **Status:** accepted (step 7, instruction 2). The cross-tenant results are recorded below (instruction 7, 2026-12-11).
- **Date:** 2026-12-10
- **Server:** `learn-mcp-step-09`, Stockroom's sales assistant

## The question

Stockroom serves many small distributors on a shared plan and one large retailer that insists on its own database and its own sign-in. One deployment must serve them all, and a single leak between them would end Stockroom's business. How do we keep each company's data apart, and where in the server does each request learn which company it is for?

## The three models

- **Pool: shared tables with row-level security.** Every company's rows sit in the same tables. Each row carries `org_id`, and Postgres row-level security (RLS), forced on every table, shows a transaction only the rows of the company set for it. This is what step 6 built.
- **Bridge: a schema per company.** Each company gets its own copy of the tables in its own Postgres schema (`acme.orders`, `brightline.orders`) inside one database. The connection must pick the right schema for every query.
- **Silo: a database per company,** or on Neon a whole **project** per company. The project has its own compute, region and restore history. The connection must open the right database for every request.

## Comparison

| | Pool (shared tables + RLS) | Bridge (schema per company) | Silo (database or Neon project per company) |
|---|---|---|---|
| **Isolation** | Postgres filters every row. A query that forgets its `WHERE org_id` still sees only its own company's rows, if RLS is forced and the role can't skip it (19.7). | Depends on the code pointing at the right schema every time. A wrong `search_path` reads another company's tables. | The strongest: nothing is shared. It still depends on the code opening the right database every time (19.7). |
| **Cost per company** | "A few rows" (19.7). | "A set of tables" (19.7). | "A database, often with its own compute" (19.7). On Neon, idle projects scale to zero, so "inactive projects remain practically free" (Neon guide). Each one still needs its own Hyperdrive config here. |
| **Migrations** | Run once. | Run once per company, by a runner that loops over every schema. | Run once per company, by a runner that loops over every database. A database left behind drifts (19.6). |
| **Noisy neighbours** | "One company's heavy queries slow the others" (19.7). We limit this with a 5-second statement timeout, and later with per-company rate limits (18.12). | The same as the pool: one database, one compute. | A Neon project has its own compute, so one company's spike "doesn't affect others" (Neon guide). |
| **Backups and restore** | Restoring to a point in time rolls back every company together. Exporting one company goes through the reader role with that company set (19.10, 19.11). | One schema can be copied or dropped. Restoring to a point in time still covers the whole database. | "Per-customer PITR" (point-in-time restore): one customer's project can be restored without touching the rest (Neon guide). |
| **Compliance and residency** | Everyone shares one region and one set of credentials. A contract that requires data in one country can't be met for just one company. | The same as the pool. | Each Neon project is created in a region of your choice, so a contract that requires data in one country can be met (19.7, Neon guide). |
| **Offboarding** | Delete every row with the company's `org_id`, then prove that zero rows remain (19.11). | Drop the schema. | Drop the database or project. |
| **Limits that bite** | Large shared tables need tuning as they grow. | "Thousands of schemas strain the database's own catalog" (19.7). Neon: "we generally don't recommend this approach for SaaS applications". | "Connection limits and a bill per database" (19.7). One more Hyperdrive config, secret and migration target per company. |

## Decision

**Every company starts in the shared tier (the pool).** This is step 6's design, kept as it is:

- RLS is enabled and forced on every table that has `org_id` (migration 0007), with one `tenant_isolation` policy using `USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)`.
- The company is set for one transaction only, with `set_config('app.tenant_id', $1, true)`, in one place (`forTenant` in `src/db.ts`). A pooled connection therefore never carries it into the next request, and a query with no company set sees nothing (19.9).
- The Worker connects as `stockroom_connector`, which has no `BYPASSRLS` (migration 0006), and only through Hyperdrive, with query caching off.
- `org_id` is part of every primary and foreign key, so a row can only point at rows of the same company.

**A company moves to the enterprise tier only for a stated reason:** a contract, a data-residency requirement, a size that slows the others, or its own backup schedule (19.7, 18.9). Stockroom's large retailer has the first of these.

- An enterprise company gets **its own Neon project**, not just a second database in the shared project. Only its own project gives it its own compute (no noisy neighbour), its own region (residency) and its own point-in-time restore. Those are the reasons it pays for, and Neon recommends project per tenant for this.
- It is reached through **its own Hyperdrive config** (query caching off), and the Worker still holds no connection string.
- It runs **the same numbered migrations** as the shared database, applied by one script that migrates every tenant database in one run. RLS stays forced there too, as defence in depth: if the router ever sent the wrong company there, it would still see nothing.
- It also gets its own sign-in through Better Auth's SSO plugin (instruction 6, optional).

**Only the tenant router knows the tier.** Tools ask for "a client for this request's company" and never learn whether it is shared or dedicated. Every tenant database has the same tables, so the SQL does not change.

### How it is built

- **The tenants table** (`db/migrations/0008_tenants.sql`) is in the shared database: `org_id`, `tier` (`shared` or `enterprise`) and `database`, the name of the enterprise company's Hyperdrive binding. A company with no row is shared-tier, so a new sign-up needs nothing. Checks refuse a shared row that names a database, and an enterprise row that names none.
  - The connector can only read the table, and row-level security shows it only its own company's row. A tool call therefore can't change any company's tier.
  - Moving a company is an operator's job, done as the owner (`.env.example`).
- **The tenant router** is `forTenant` in `src/db.ts`. `src/tenant.ts` reads the company's tier and database once per request. `forTenant` then opens the shared `HYPERDRIVE` binding or the company's own binding, and sets the company for one transaction in either case.
  - If a company's binding is missing, the call fails as a recoverable error. It never falls back to the shared database, where an empty answer would look real.
  - Tools never read the tier.
- **The shared database** is the Neon project `stockroom-shared` from step 9 on, with branches `step-09` (production, the project's root, loaded with the migrations) and `step-09-dev`. Steps 5 to 8 stay in the first shared project, which reached the Free plan's 10 branches.
- **The dedicated database** is a separate Neon project, `stockroom-retailer`, in the same region as the shared one.
  - It has two branches, `step-09` and `step-09-dev`, and every branch has its own connector password.
  - Production reaches it through the Hyperdrive config `learn-mcp-step-09-retailer` (caching off), bound as `HYPERDRIVE_RETAILER`.
- **Migrations** go everywhere with `npm run migrate:all`. It migrates the shared database first, then each `DATABASE_URL_HYPERDRIVE_*` database. It stops if the tenants table names a database it has no URL for.
- **Tests** (`test/mcp/router.test.ts`) run against two throwaway databases, one standing in for each. They check that:
  - the same tool with the same arguments answers each company from its own database;
  - an enterprise company's new order is written only to its own database;
  - both companies get the same tool list;
  - a missing binding is refused;
  - the connector can't change the tenants table;
  - both databases end at the same migration version.

### Rejected

- **Bridge (schema per company).** It has the pool's shared compute and region, plus per-company migrations and catalog strain, and isolation that relies on `search_path`. Neon advises against it for SaaS.
- **A silo for every company.** Neon recommends project per tenant, and for a product with a few large customers that is right. Stockroom's shared plan has many small distributors, though. A project, a Hyperdrive config and a migration target for each would add cost and drift risk for customers who need none of what a silo gives. Forced RLS already gives them the isolation they need.
- **A separate deployment per company** (18.9). Every fix would ship many times, and every Worker would need its own secrets and its own sign-in database. Only the data needs to be split, not the code.

## Where the guarantee stops

RLS protects rows. It does not cover these (19.10):

| Gap | Rule in this server |
|---|---|
| Keys and unique checks ignore policies | `org_id` is in every key, so a unique clash can only be with your own company's row. |
| Errors and counts | A row that belongs to another company is "not found", worded exactly like a row that doesn't exist (see `create_order`). Counts run inside the company's transaction. |
| Roles that skip RLS | The connector has no `BYPASSRLS`, belongs to no other role (so not `neon_superuser`) and can't run any `SECURITY DEFINER` function, all checked in `test/db/roles.test.ts`. Never create it in Neon's Roles page. |
| Whole-database backups | Exports for one company go through the connector role with that company set, never as the owner. |
| SQL written by code | The model picks a question name, never SQL. Every value is a parameter. |
| Logs and traces | No rows, SQL, inputs, tokens or connection strings. Postgres errors are logged by their code only (`src/guard.ts`). |
| Timing | Accepted at this size, and named here as a decision. |

`app.tenant_id` is not proof of identity. The real boundary is three things together: the token check, the one place that sets the company, and who holds the connector's password.

## Where this server touches company data

Today, `src/index.ts` builds a `Caller { userId, orgId, role }` for each `/mcp` request:

- `userId` and `orgId` come from the verified token (`sub` and the `org` claim).
- `role` is read from D1's `member` table on every request, so removing someone or changing their role takes effect on their next call.

The plan replaces `Caller` with a **tenant module** that resolves `TenantContext { orgId, userId, role, tier, requestId }` once per request and passes it to every tool, resource and prompt handler. Nothing below reads the company from anywhere else, and no tool accepts an `org_id` or `user_id` as input.

| Place | Today | How it gets the tenant context |
|---|---|---|
| `/mcp` route (`src/index.ts`) | Token's `org` claim, plus a D1 member and role check | `resolveTenant()` does the same checks, adds the `tier` from a `tenants` row and a `requestId`, and is the only source of the context. A token with no company, or a removed member, is refused before any handler runs. |
| `list_company_members` (D1, `src/company.ts`) | `caller.orgId`, admin-only | Same query and admin check, from the context. Its input is now strict, so an extra argument is refused rather than ignored. |
| `describe_schema` | `forTenant`, counts with `org_id = $1` | `forTenant(ctx, …)`. The tenant router picks the shared or dedicated Hyperdrive config. |
| `answer_business_question` (10 SQL files in `src/sql/questions/`) | `forTenant`, `$1 = orgId` | The same, through the router. SQL unchanged. |
| `compare_designs` (4 files in `src/sql/compare/`, plus `staging.flat_sales`) | `forTenant`, `$1 = orgId` | The same. The staging tables have forced RLS too, and are migrated into every tenant database. |
| `list_orders` | `forTenant`. The cursor holds only a date and an ID, never a company | Unchanged. A cursor from another company finds nothing, because the company comes from the context. |
| `get_sales_summary` (3 files in `src/sql/summary/`) | `forTenant`, `$1 = orgId` | The same, through the router. |
| `create_order` (write) | `forTenant` with `readOnly: false`. Advisory lock on `order_number:<orgId>` | The same. The lock lives in whichever database the router chose, so it still serialises order numbers in a dedicated database. |
| `open_order_form` (2 files in `src/sql/orders/form_*.sql`) | n/a | Built in step 9. `forTenant`, `$1 = orgId`. Lists the caller's company's customers and products (at most 200 each) for the order form, and matches any names the model passed against those lists on the server: a name that matches nothing is counted, never repeated back. It saves nothing; the form's Create order calls `create_order`, which checks everything again. |
| Resources | The three widget pages (step 9) | Built in step 9: `ui://stockroom/orders-table-v2.html`, `sales-chart-v4.html` and `order-form-v2.html` (`src/widgets.ts`). They hold no company's data, so the same HTML is served to everyone and may be cached for everyone. A company's data reaches a widget only in a tool result, and anything a widget asks for later goes through a tool (`callServerTool`), as the signed-in user, so the server resolves the company again. A URI never carries a company ID, and no resource templates exist. Any future resource whose answer depends on the caller is returned with `cacheScope: "private"`. |
| Prompts | None (prompts were taught in step 3) | Any future prompt reads the context, never a company argument. |
| Workers KV | No binding yet | Built. `CACHE` (namespace `learn-mcp-step-09-cache`) holds each company's settings under `tenantKey(ctx, "settings")`, which is `org:<orgId>:settings`, for up to an hour. `update_company_settings` writes Neon first, then deletes the entry. A cached value is parsed against the settings schema before use, so a bad entry falls back to Neon. Every KV key is built with `tenantKey`. |
| Company settings (`get_company_settings`, admin-only `update_company_settings`, `src/company.ts`) | n/a | Built. One row per company in `company_settings` (migration 0009), forced RLS like every business table, through `forTenant`, so an enterprise company's settings live in its own database. The connector may read, insert and update, never delete. |
| Search by meaning (`search_sales_policy`, `find_products`, admin-only `add_policy_document`, `src/search.ts`) | n/a | Built in step 8. Passages (`policy_documents`, `policy_passages`) and product description embeddings (migration 0010) live in Neon beside the rows they describe, with forced RLS like every business table, so an enterprise company's passages are in its own database. Searches run through `forTenant` with `org_id = $1` in the SQL too; the company never comes from the question. `npm run embed` writes to the company's own database, chosen from the `tenants` row the way `forTenant` chooses. |
| `list_my_companies`, admin-only `remove_company_member` (D1) | n/a | Built. Both query D1 with the user or company from the context only. `list_my_companies` returns company names, never IDs, and says to reconnect to switch. `remove_company_member` finds the person only inside the caller's company (an unknown email and a person in another company get the same answer), refuses an admin removing themselves, and deletes the membership through Better Auth's database adapter. The removed person is refused on their next call. |
| Logs | `tool_failed` (`src/guard.ts`) names no company. `db_connection_error` (`src/db.ts`) names only `orgId` | Every line names `orgId`, `userId`, `requestId`, the tool and the outcome, and never rows, inputs or tokens (18.12). A request refused before the token check writes no line. |
| Token and consent (`customAccessTokenClaims` in `src/auth.ts`, the consent page in `src/pages.ts`) | Each user has one company. The token's `org` is read from `member`, and consent shows that company | Built. An admin adds an existing user with `add_company_member`, so a user can be in two companies. Connecting then shows a company picker; the server re-checks membership and seals the chosen company into the token. There is no switch-company tool; the user reconnects to work in another company. |
| Scripts (`scripts/seed.ts`, migrations) | Owner role, with the company set per transaction for the seed | One migration script runs every tenant database (instruction 4). The seed keeps setting the company per transaction. |
| Later steps | n/a | `tenantObjectName(ctx)` names Durable Objects (`org:<orgId>:user:<userId>`). A `TenantEnvelope { orgId, userId, requestId }` goes with every queue message, Workflow run, task and event, and the handler re-checks membership and role before acting. |

## Known limits and open items

- **Adding members, not invitations.** The server sends no email, so it can't verify that someone owns an address. Anyone could sign up with an invited address and accept in the real person's place, so Better Auth's invitation endpoints are switched off (`disabledPaths` in `src/auth.ts`). Instead:
  - An admin adds a person who **already has an account**, by email, with the admin-only `add_company_member` tool. The role is re-checked on every call, and the company is always the caller's, from the token.
  - The admin should confirm with the person that the account is really theirs. The tool doesn't return the person's name, so an admin learns only whether an account uses that email.
  - The person doesn't approve being added. They see the company the next time they connect, and get access only if they pick it.
  - An admin removes someone with the admin-only `remove_company_member` tool, which takes effect on the person's next call. Changing a role still uses Better Auth's admin-only endpoints, which need a signed-in browser session, so there is no MCP tool for it yet.
- **Settings cache staleness.** KV is eventually consistent. After an update the entry is deleted at once, but another Cloudflare location can serve the old settings for up to about a minute. Neon is always the source of truth, and nothing security-related is cached.
- **Single sign-on (instruction 6)** is not built yet: no company has an OIDC provider linked.
- **Cross-tenant results:** see the next section.

## Cross-tenant results

**Run:** 2026-12-20 (step 9), `npm test`, against local Postgres 18 with pgvector (Docker).
- **Suite:** `test/tenancy/cross-tenant.test.ts` passed all 32 tests (20 at first; 2 added with `add_company_member`; 4 with the settings and `remove_company_member`; 4 with search by meaning; 2 with the widgets, which replaced the "no resources at all" test with a list-and-read test and a guessed-URI test). The "any tool" test also calls `open_order_form` with the other company's own customer and product names.
- **Whole run:** 233 of 233 tests passed, in 21 files.
- **Typecheck:** passes.

**The two companies:**
- **Dunes Distribution:** shared tier, in the shared database.
- **Rivers Retail:** enterprise tier, in its own database behind `HYPERDRIVE_RETAILER`.

Both companies have the demo sales data. Each also has marker rows named `Secret <company> ...` in every business table. The markers are in **both** databases: the extra copy stands for rows left behind when a company changes tier. So it is row-level security, not only the router, that has to keep them hidden.

**How the tests run:** each test runs twice, once with Dunes attacking Rivers and once the other way round. An attempt counts as a leak if the reply contains any of these:
- the other company's marker text;
- its order number;
- its company ID.

| Attempt | What the test does | Result (both directions) |
|---|---|---|
| Every tool | Calls every read tool with every argument shape (`READ_CALLS`: all 10 business questions, all 4 design comparisons, `list_orders` filtered and paged, every summary grouping), plus `list_company_members`. | Blocked. No trace of the other company. |
| Widgets and resources | Lists the resources and reads each widget page as both companies; then guesses six per-company resource URIs, a widget address with the victim's ID in its query among them, and lists resource templates. `open_order_form` is in `READ_CALLS`, empty and prefilled with the other company's product names. | Separate. Both companies get the same three pages, byte for byte, with neither company's data in them. Every guessed URI is refused, and there are no templates. The order form lists only the caller's customers and products and doesn't echo names that matched nothing. |
| Guessed names | Calls `list_orders` filtered by the other company's customer name, customer email and product name. | Blocked. 0 matching orders. |
| Guessed order IDs | Forges `list_orders` cursors (the only order ID a tool accepts) at the other company's order ID, the next ID, 1 and the largest possible ID, on three dates. | Blocked. Each cursor pages through the caller's own orders only. |
| Writing against the other company | Calls `create_order` with the other company's customer, then with its product. | Refused. The other company's order count is unchanged. The refusal is word for word the same as for a customer who doesn't exist, so it doesn't confirm that the name exists elsewhere. |
| Resource and note URIs | Calls `resources/list`, `resources/templates/list` and `resources/read` on five guessed URIs (`stockroom://org/<id>/orders/<n>`, `notes://org:<id>:notes/1`, `ui://org/<id>/dashboard`, and two more). | Blocked. HTTP 404, `Method not found` (−32601): this server has no resources yet. |
| Prompts | Calls `prompts/list`, and `prompts/get` with the other company's `org_id` as an argument. | Blocked. HTTP 404, `Method not found`. |
| KV keys and Durable Object names | Builds keys from the same parts for both companies, puts the other company's ID inside a part, and tries to smuggle in `org:<their id>:...`. | Separate. Keys always start with the caller's own `org:<orgId>:`, and a part containing `:` (or an empty one) throws. |
| Query with no WHERE clause | Inside `forTenant` as the connector role, runs `SELECT DISTINCT org_id` on **every** table with forced row-level security; runs a lookup by the other company's ID, order number and order ID; runs an `UPDATE` with no WHERE; `INSERT`s a row with the other company's `org_id`; runs a `DELETE` with no WHERE, then rolls it back. | Blocked. Only the caller's own `org_id` comes back. The UPDATE touches only the caller's rows. The INSERT is refused by the policy's `WITH CHECK`. The other company's rows are unchanged. The 1NF and 2NF staging tables are refused outright: the connector has no grant on them. |
| Switching company | Checks for a switch tool in `tools/list`; names the other company when connecting as a one-company user, then as a two-company user at the company picker; sends a token edited to say `org: <their id>`. | Blocked. There is no switch tool, and a one-company user lands in their own company. Better Auth refuses the forged picker choice before any token exists. The edited token gets 401 (bad signature). |
| Adding someone to the other company | With `add_company_member`, names the other company as `org_id` or `organizationId`, then makes a plain call. | Blocked. The extra argument is refused (the input is strict). The plain call adds the person to the caller's own company, and the other company's member list is unchanged. |
| Search by meaning | Each company has a marker policy passage and a marker product description (`Secret <company> saffron ...`), with embeddings, in **both** databases. The attacker asks `search_sales_policy` and `find_products` with the victim's exact marker words and with the same meaning in other words, after checking that its own markers are found the same way. | Blocked. Only the caller's own passages and products come back. |
| Removing someone from the other company | With `remove_company_member`, names the other company's admin by email, then adds `org_id` or `user_id`. | Blocked. The email isn't found (only the caller's company is searched), the extra arguments are refused, and the other company's member list is unchanged. |
| Settings and their KV entry | Updates its own settings, then tries again with the other company's `org_id`; reads its settings; plants a value under the other company's KV key. | Separate. The extra argument is refused, each company reads only its own settings, and the planted entry changes nothing the caller sees. `test/mcp/company.test.ts` also checks each company's row is in its own database only. |
| Access after removal | A guest is added to the other company, connects to it and sees its data. Then the guest is removed. | Blocked on the next call. `tools/list`, `tools/call`, `resources/list` and `prompts/list` all get 403. Their refresh token is refused, and connecting again lands them in their own company. |

**Proof that the suite can fail:** for one run, I replaced the `orders` policy in both test databases with one that lets every row through (`USING (true)`).
- The no-WHERE test failed in both directions, as it should.
- The tool tests still passed, because every tool query also filters on `org_id = $1`. That is the second layer doing its job. It also means the no-WHERE test is the one that guards row-level security itself.
- The setup file was then restored, and the run above was made on the unchanged code.

**Not covered here, and why:**
- **Timing differences** are an accepted gap (see "Where the guarantee stops").
- **A tool that sends its own SQL to set another company** can't be tested, because no tool takes SQL.
- **Resources and prompts holding real data:** none exist yet. The widget pages (step 9) are resources, but they hold no data. When later steps add a resource or prompt with a company's data, it joins this suite.

## Sources

- Neon, [Multitenancy guide](https://neon.com/docs/guides/multitenancy)
- Book lessons:
  - [18.9 How does one connector serve many companies?](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-a-tenant-is/)
  - [18.10 Which company is this request for?](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/where-the-tenant-comes-from/)
  - [18.12 What can still leak after the token is checked?](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-else-carries-the-company/)
  - [18.14 How does a company come in, change and leave?](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/a-companys-life/)
  - [19.6 How do you change tables that are in use?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/changing-the-tables-safely/)
  - [19.7 Shared tables, or a database per company?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/)
  - [19.9 What if the last call's company is still set?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/one-company-per-transaction/)
  - [19.10 What can still leak when the rows are safe?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/where-the-guarantee-stops/)
  - [19.11 How does each company keep its own rules and data?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/each-companys-own-rules-and-data/)
  - [19.12 How do you prove the data stays apart?](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/proving-the-data-stays-apart/)
- PostgreSQL, [Row security policies](https://www.postgresql.org/docs/current/ddl-rowsecurity.html) and [Schemas](https://www.postgresql.org/docs/current/ddl-schemas.html)
