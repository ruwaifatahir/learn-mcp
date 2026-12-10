Live MCP URL: https://learn-mcp-step-06.hausofagents.workers.dev/mcp

Done when: Done when database is safe to read and write. And no cross tenant leak happens even if query has a bug.
What I want to learn: RLS


## Why two secret files (.dev.vars and .env)

- `.dev.vars` holds the Worker's secrets (auth). Wrangler gives everything in it to the Worker.
- `.env` holds the dev database strings: the owner string (migrations, seed) and the connector string (Hyperdrive in `npm run dev`).
- Why not one file? I tested Wrangler 4.171:
  - Hyperdrive string in `.dev.vars`: Wrangler errors. It reads that variable only from `.env` or the shell.
  - Everything in `.env` only: the Worker gets every value, including the owner password.
  - Both files: the Worker gets only `.dev.vars`; `.env` only feeds Wrangler's Hyperdrive string. This is what I use.
- Setting the strings in the terminal each time also works, but they would end up in shell history, and they'd need retyping in every new terminal.
- Each file has its own example: `.dev.vars.example` and `.env.example`.
- Production strings are never saved: I fetch the owner string with `neonctl` for one command, and the connector string lives only in Hyperdrive.

## Row-level security: which check catches which bug

RLS is on and forced on every table with an `org_id` (migration 0007). There is one policy per table for all roles: `USING` and `WITH CHECK (org_id = current_setting('app.tenant_id', true))`. With no company set, a query sees nothing. `forTenant` (src/db.ts) sets the company per transaction, and the seed script does the same.

The checks:
- **Data matrix** (`test/mcp/matrix.test.ts`): it acts as A (demo data), B (one small order) and E (empty) against every table and every tool. Each company must see only its own data, A's answers must differ from E's, B can't write a row for A, and B gets the same "not found" for A's customer as for one that doesn't exist.
- **Role check** (`test/db/roles.test.ts`): it reads the catalog to check that RLS is forced, there is one policy, WITH CHECK isn't `true`, every key has `org_id`, nobody may TRUNCATE, and the connector can reach no SECURITY DEFINER function, owner-run view or materialized view.
- **Query check** (`test/mcp/queries.test.ts`): it runs every tool for two companies with identical data, once normally and once with the Worker connected as a superuser, which skips RLS. The answers must match, so every query has to filter by `org_id` on its own.

Each bug was planted, then removed:

| Planted bug | Matrix | Query check | Role check |
| --- | --- | --- | --- |
| 1. `WITH CHECK (true)` on `orders` | ✅ caught: B wrote an order for A | – | ✅ caught |
| 2. `list_orders` queries outside `forTenant` | ✅ caught: A saw nothing, the same as E (it fails closed) | ✅ caught | – |
| 3. No `org_id` filter in `describe_schema`'s customer count | ❌ missed: RLS still hid B's rows | ✅ caught: it counted every company's customers | – |

Bug 3 is why the query check exists: RLS hides the bug, so the matrix passes. It is still a leak waiting for one policy change or one BYPASSRLS role. That happened for real: Neon's `neondb_owner` has BYPASSRLS. A step-5 test summed `staging.flat_sales` with no `org_id` filter, ran as the owner, and failed whenever another test had seeded first. It is fixed now.

Other gaps closed (lesson 19.10):
- Logs: `guard()` logs only the SQLSTATE code of a Postgres error, because the message can quote row values.
- Not found: the reply is the same whether a row is missing or belongs to another company.
- TRUNCATE: revoked from both roles (migration 0006), because RLS doesn't cover it.

## Reflection

What I learnt: How row level security protect the rows with dynamic context. 
What was hard: Nothing was that hard once I grabbed the concepts. Reading sql was maybe a challenge for me. That's why I plan to learn DBMS and SQL on my own. 
What I would learn on my own: RLS in detail

## Practice

Practice: 1 B, 2 C, 3 A, 4 D, 5 B, 6 C, 7 C, 8 C, 9 C, 10 B, 11 A, 12 B, 13 D, 14 A, 15 C (11/15; missed 6, 7, 12, 14)
