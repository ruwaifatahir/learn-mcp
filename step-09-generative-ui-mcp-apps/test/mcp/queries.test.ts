import { env, exports } from "cloudflare:workers";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyDemoData } from "../../scripts/seed.ts";
import { mcpClient, READ_CALLS, signUp } from "../setup/mcp";
import { loadPolicies } from "../setup/search";

// The query check: is every tool query filtered by org_id on its own?
//
// The data matrix can't tell. With row-level security on, a query that
// forgets `org_id = $1` still sees only the caller's rows, so every answer
// looks right. That is the point of row-level security, but the missing
// filter is still a bug: it is one policy change (or one BYPASSRLS role) away
// from a leak, and the tools must not depend on a single guard.
//
// So this runs every tool twice, for two companies with identical data:
// - A, normally: as the connector role, with row-level security.
// - A2, with the Worker's database switched to this run's owner, a superuser
//   that skips row-level security. Here only the queries' own filters stand
//   between A2 and everyone else's rows.
// The answers must be identical. A query without its org_id filter would also
// count the other companies in this database (C, below, at least), and its
// answer would differ.

async function companyUser(name: string) {
  const user = await signUp(name);
  return { ...user, ...mcpClient((request) => exports.default.fetch(request), user.token) };
}

let a: Awaited<ReturnType<typeof companyUser>>;
let a2: Awaited<ReturnType<typeof companyUser>>;
let owner: pg.Client;

beforeAll(async () => {
  [a, a2] = await Promise.all([companyUser("Ann"), companyUser("Anna")]);
  const c = await signUp("Carl");
  owner = new pg.Client({ connectionString: env.TEST_OWNER_DATABASE_URL });
  owner.on("error", () => {}); // see src/db.ts
  await owner.connect();
  for (const company of [a, a2, c]) {
    await copyDemoData(owner, company.orgId);
    await loadPolicies(owner, company.orgId, "dunes");
  }
  // C differs from A in one way the demo copies don't: a much higher order
  // number, so a next-number query without its filter picks the wrong one.
  await owner.query("UPDATE orders SET order_number = 'SO-9000' WHERE org_id = $1 AND order_number = 'SO-1421'", [c.orgId]);
});

afterAll(async () => {
  await owner?.end();
});

/** Calls a tool as A2, with the Worker connected as the owner, which skips row-level security. */
async function callSkippingRowLevelSecurity(tool: string, args: Record<string, unknown>) {
  const hyperdrive = env.HYPERDRIVE;
  // 127.0.0.1, not localhost (see vitest.config.ts). src/db.ts reads
  // env.HYPERDRIVE on every call, so this switches it for this call only.
  Object.assign(env, { HYPERDRIVE: { connectionString: env.TEST_OWNER_DATABASE_URL.replace("localhost", "127.0.0.1") } });
  try {
    return await a2.call(tool, args);
  } finally {
    Object.assign(env, { HYPERDRIVE: hyperdrive });
  }
}

describe("every tool query filters by org_id itself", () => {
  // The member tools and list_my_companies use D1, not Neon. The settings
  // tools are checked company against company in test/mcp/company.test.ts,
  // because the KV cache would answer the second run here.
  it("covers every tool (the member tools use D1; the settings tools are in company.test.ts)", async () => {
    const { tools } = await a.rpc<{ tools: { name: string }[] }>("tools/list");
    const covered = new Set([
      ...READ_CALLS.map(([tool]) => tool),
      "create_order",
      "list_company_members",
      "add_company_member",
      "remove_company_member",
      "list_my_companies",
      "get_company_settings",
      "update_company_settings",
      "add_policy_document",
    ]);
    expect(tools.map((tool) => tool.name).filter((name) => !covered.has(name))).toEqual([]);
  });

  it("really skips row-level security in the second run", async () => {
    const { rows } = await owner.query<{ super: boolean }>("SELECT rolsuper AS super FROM pg_roles WHERE rolname = current_user");
    expect(rows).toEqual([{ super: true }]);
  });

  for (const [tool, args] of READ_CALLS) {
    it(`${tool} ${JSON.stringify(args)}`, async () => {
      expect(await callSkippingRowLevelSecurity(tool, args)).toEqual(await a.call(tool, args));
    });
  }

  it("create_order", async () => {
    // Both companies get the same order, and with filtered queries the same
    // reply: the same customer (not one per company), the same products and
    // prices, and the same next number, SO-1422.
    const args = { customer: "Chai Corner", items: [{ product: "Butter 200g", quantity: 2 }, { product: "Rusk 400g", quantity: 1 }] };
    const normal = await a.call("create_order", args);
    expect(normal.structuredContent?.order_number).toBe("SO-1422");
    expect(await callSkippingRowLevelSecurity("create_order", args)).toEqual(normal);
  });
});
