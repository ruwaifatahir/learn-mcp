import { env, exports } from "cloudflare:workers";
import pg from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { copyDemoData } from "../../scripts/seed.ts";
import { claimsOf, mcpClient, refresh, signIn, signUp, textOf } from "../setup/mcp";

// The tenant context (src/tenant.ts) through the real /mcp route: the company
// comes only from the token chosen when connecting, membership and role are
// read again on every request, and no argument can name another company.
// Each test here tries to get past one of those rules, and must fail.

async function companyUser(name: string) {
  const user = await signUp(name);
  return { ...user, ...mcpClient((request) => exports.default.fetch(request), user.token) };
}

/** Adds an existing user to another company, as a plain member. */
async function addMember(orgId: string, userId: string) {
  await env.DB.prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)`)
    .bind(crypto.randomUUID(), orgId, userId, new Date().toISOString())
    .run();
}

const setRole = (orgId: string, userId: string, role: string) =>
  env.DB.prepare(`UPDATE member SET role = ? WHERE organizationId = ? AND userId = ?`).bind(role, orgId, userId).run();

/** POSTs a bare tools/list with a bearer token; only for refusals, which come before MCP checks the request. */
async function statusFor(token: string): Promise<number> {
  const response = await exports.default.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/list",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    }),
  );
  return response.status;
}

describe("a removed member", () => {
  it("is refused on their next call, though their token is still valid, and can't refresh it", async () => {
    const owner = await companyUser("Olga");
    const leaver = await signUp("Lee");
    await addMember(owner.orgId, leaver.userId);
    const inOwners = await signIn(leaver.email, owner.orgId);
    expect(inOwners.orgId).toBe(owner.orgId);
    await mcpClient((request) => exports.default.fetch(request), inOwners.token).rpc("tools/list"); // works while a member

    await env.DB.prepare(`DELETE FROM member WHERE organizationId = ? AND userId = ?`).bind(owner.orgId, leaver.userId).run();

    expect(await statusFor(inOwners.token)).toBe(403);
    expect((await refresh(inOwners)).ok).toBe(false);
    // Their own company is untouched: that connection still works.
    await mcpClient((request) => exports.default.fetch(request), leaver.token).rpc("tools/list");
  });
});

describe("a demoted admin", () => {
  it("loses the admin tool on the next call with the same token, and gets it back when promoted", async () => {
    const admin = await companyUser("Dana");
    expect((await admin.call("list_company_members", {})).isError).toBeFalsy();

    await setRole(admin.orgId, admin.userId, "member");
    const refused = await admin.call("list_company_members", {});
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("Forbidden (403)");
    expect(refused.structuredContent).toBeUndefined();

    // Membership still lets them read their company's data as a member.
    expect((await admin.call("describe_schema", {})).isError).toBeFalsy();

    await setRole(admin.orgId, admin.userId, "admin");
    expect((await admin.call("list_company_members", {})).isError).toBeFalsy();
  });

  it("is treated as a member when the role is one the server doesn't know", async () => {
    const admin = await companyUser("Uma");
    await setRole(admin.orgId, admin.userId, "owner");
    expect((await admin.call("list_company_members", {})).isError).toBe(true);
  });
});

describe("a person in two companies", () => {
  it("picks the company when connecting, and each connection keeps its company for life", async () => {
    const first = await companyUser("Fay");
    const second = await companyUser("Gus");
    await addMember(second.orgId, first.userId);

    // Two companies now, so connecting asks which one.
    const asFirst = await signIn(first.email, first.orgId);
    const asSecond = await signIn(first.email, second.orgId);
    expect(asFirst.askedForCompany).toBe(true);
    expect(asFirst.orgId).toBe(first.orgId);
    expect(asSecond.orgId).toBe(second.orgId);

    // A refresh keeps the connection's company; it never moves it to the other one.
    for (const connection of [asFirst, asSecond]) {
      const refreshed = await refresh(connection);
      expect(refreshed.ok).toBe(true);
      const { access_token } = (await refreshed.json()) as { access_token: string };
      expect(claimsOf(access_token).org).toBe(connection.orgId);
    }

    // The role is per company: admin of their own, member of Gus's.
    const inFirst = mcpClient((request) => exports.default.fetch(request), asFirst.token);
    const inSecond = mcpClient((request) => exports.default.fetch(request), asSecond.token);
    expect((await inFirst.call("list_company_members", {})).isError).toBeFalsy();
    expect((await inSecond.call("list_company_members", {})).isError).toBe(true);
  });

  it("can't connect to a company by choosing one they don't belong to", async () => {
    const person = await companyUser("Hal");
    const other = await companyUser("Ida");
    const third = await companyUser("Jo");
    await addMember(other.orgId, person.userId);
    // The company page would only list Hal's two companies; a forged choice of
    // a third is refused by Better Auth before any token is issued.
    await expect(signIn(person.email, third.orgId)).rejects.toThrow();
  });
});

describe("no argument can name another company", () => {
  type Tool = { name: string; inputSchema: { properties?: Record<string, unknown> } };
  let a: Awaited<ReturnType<typeof companyUser>>;
  let b: Awaited<ReturnType<typeof companyUser>>;

  beforeAll(async () => {
    a = await companyUser("Ann");
    b = await companyUser("Ben");
    // Only B has sales data, so anything A sees of it would be a leak.
    const client = new pg.Client({ connectionString: env.TEST_OWNER_DATABASE_URL });
    client.on("error", () => {}); // see src/db.ts
    await client.connect();
    try {
      await copyDemoData(client, b.orgId);
    } finally {
      await client.end();
    }
  });

  it("offers no tool an input for a company, user or tenant", async () => {
    const { tools } = await a.rpc<{ tools: Tool[] }>("tools/list");
    for (const tool of tools) {
      for (const property of Object.keys(tool.inputSchema.properties ?? {})) {
        expect(property, `${tool.name}.${property}`).not.toMatch(/org|user|company|tenant|member/i);
      }
    }
  });

  it("ignores or refuses a company or user named in the arguments", async () => {
    const extra = { orgId: b.orgId, org_id: b.orgId, userId: b.userId, user_id: b.userId };

    // The member and company tools are strict: an argument they don't know is refused outright.
    const members = await a.call("list_company_members", extra);
    expect(members.isError).toBe(true);
    expect(members.structuredContent).toBeUndefined();

    const rows = await a.call("answer_business_question", { question: "top_customers", ...extra });
    expect(rows.structuredContent?.rows ?? []).toEqual([]);

    const orders = await a.call("list_orders", extra);
    expect(orders.structuredContent?.matching_orders ?? 0).toBe(0);

    const summary = await a.call("get_sales_summary", { group_by: "customer", ...extra });
    expect((summary.structuredContent?.totals as { orders: number } | undefined)?.orders ?? 0).toBe(0);

    const schema = await a.call("describe_schema", extra);
    for (const table of (schema.structuredContent?.tables ?? []) as { rowsForYourCompany: number }[]) {
      expect(table.rowsForYourCompany).toBe(0);
    }

    // create_order is strict: an argument it doesn't know is refused outright.
    const created = await a.call("create_order", { customer: "Chai Corner", items: [{ product: "Tea", quantity: 1 }], ...extra });
    expect(created.isError).toBe(true);
    expect(created.structuredContent).toBeUndefined();
  });
});
