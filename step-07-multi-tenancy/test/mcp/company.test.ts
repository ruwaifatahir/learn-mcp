import { env, exports } from "cloudflare:workers";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mcpClient, signIn, signUp, textOf } from "../setup/mcp";

// The company tools (src/company.ts): list_my_companies, the settings in Neon
// with their KV cache, and remove_company_member. Each is tried as a member
// (refused where it should be), as an admin, and company against company,
// with one company shared-tier and one on its own database.

async function companyUser(name: string) {
  const user = await signUp(name);
  return { ...user, ...mcpClient((request) => exports.default.fetch(request), user.token) };
}

/** Connects `email` again in `orgId`'s company, as a new connection. */
async function inCompany(email: string, orgId: string) {
  const user = await signIn(email, orgId);
  return { ...user, ...mcpClient((request) => exports.default.fetch(request), user.token) };
}

async function ownerOf(url: string) {
  const client = new pg.Client({ connectionString: url });
  client.on("error", () => {}); // see src/db.ts
  await client.connect();
  return client;
}

/** A company's settings row, read as the owner (who has no BYPASSRLS here, so the company is set first). */
async function settingsRow(client: pg.Client, orgId: string) {
  await client.query("BEGIN");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
  const { rows } = await client.query("SELECT currency, updated_by FROM company_settings WHERE org_id = $1", [orgId]);
  await client.query("COMMIT");
  return rows[0];
}

const DEFAULTS = { currency: "PKR", fiscalYearStart: 7, salesThreshold: 100_000 };

let shared: pg.Client;
let retailerDb: pg.Client;
let distributor: Awaited<ReturnType<typeof companyUser>>;
let retailer: Awaited<ReturnType<typeof companyUser>>;

beforeAll(async () => {
  shared = await ownerOf(env.TEST_OWNER_DATABASE_URL);
  retailerDb = await ownerOf(env.TEST_RETAILER_OWNER_DATABASE_URL);
  distributor = await companyUser("Dina");
  retailer = await companyUser("Raza");
  // Raza's company moves to its own database; Dina's stays shared.
  await shared.query("INSERT INTO tenants (org_id, tier, database) VALUES ($1, 'enterprise', 'HYPERDRIVE_RETAILER')", [retailer.orgId]);
});

afterAll(async () => {
  await shared?.end();
  await retailerDb?.end();
});

describe("company settings", () => {
  it("starts with the defaults", async () => {
    const result = await distributor.call("get_company_settings", {});
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual(DEFAULTS);
    expect(textOf(result)).toContain("July");
  });

  it("lets an admin change some settings, keeps the rest, and clears the cache so the change shows at once", async () => {
    await retailer.call("get_company_settings", {}); // fills the cache with the defaults
    const saved = await retailer.call("update_company_settings", { currency: "USD", salesThreshold: 2500 });
    expect(saved.isError).toBeFalsy();
    expect(saved.structuredContent).toEqual({ currency: "USD", fiscalYearStart: 7, salesThreshold: 2500 });
    expect((await retailer.call("get_company_settings", {})).structuredContent).toEqual(saved.structuredContent);

    const again = await retailer.call("update_company_settings", { fiscalYearStart: 1 });
    expect(again.structuredContent).toEqual({ currency: "USD", fiscalYearStart: 1, salesThreshold: 2500 });
  });

  it("saves each company's settings in its own database, under its own cache key", async () => {
    await distributor.call("update_company_settings", { currency: "AED" });
    await retailer.call("update_company_settings", { currency: "GBP" });

    // The shared company's row is in the shared database only, and the
    // enterprise company's in its own database only.
    expect(await settingsRow(shared, distributor.orgId)).toEqual({ currency: "AED", updated_by: distributor.userId });
    expect(await settingsRow(retailerDb, distributor.orgId)).toBeUndefined();
    expect(await settingsRow(retailerDb, retailer.orgId)).toMatchObject({ currency: "GBP" });
    expect(await settingsRow(shared, retailer.orgId)).toBeUndefined();

    // Neither sees the other's, through the cache or around it.
    expect((await distributor.call("get_company_settings", {})).structuredContent).toMatchObject({ currency: "AED" });
    expect((await retailer.call("get_company_settings", {})).structuredContent).toMatchObject({ currency: "GBP" });
    expect(await env.CACHE.get(`org:${distributor.orgId}:settings`, "json")).toMatchObject({ currency: "AED" });
    expect(await env.CACHE.get(`org:${retailer.orgId}:settings`, "json")).toMatchObject({ currency: "GBP" });
  });

  it("refuses a member, and changes nothing", async () => {
    const member = await signUp("Mehr");
    await distributor.call("add_company_member", { email: member.email });
    const asMember = await inCompany(member.email, distributor.orgId);

    const before = (await asMember.call("get_company_settings", {})).structuredContent;
    const refused = await asMember.call("update_company_settings", { currency: "EUR" });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("Forbidden (403)");
    expect((await distributor.call("get_company_settings", {})).structuredContent).toEqual(before);
  });

  it("refuses an empty change, an unknown currency, and an argument naming a company", async () => {
    for (const args of [{}, { currency: "BTC" }, { fiscalYearStart: 13 }, { salesThreshold: -1 }, { currency: "USD", org_id: retailer.orgId }]) {
      const result = await distributor.call("update_company_settings", args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
    expect(await settingsRow(retailerDb, retailer.orgId)).toMatchObject({ currency: "GBP" });
  });

  it("ignores a cache entry that isn't valid settings, and reads Neon instead", async () => {
    await env.CACHE.put(`org:${distributor.orgId}:settings`, JSON.stringify({ currency: "XXX" }));
    expect((await distributor.call("get_company_settings", {})).structuredContent).toMatchObject({ currency: "AED" });
  });
});

describe("list_my_companies", () => {
  it("lists only the caller's companies, by name, and marks the one this connection is for", async () => {
    const owner = await companyUser("Lina");
    const person = await signUp("Omar");
    await owner.call("add_company_member", { email: person.email });
    const there = await inCompany(person.email, owner.orgId);

    const result = await there.call("list_my_companies", {});
    expect(result.isError).toBeFalsy();
    const companies = result.structuredContent?.companies as { name: string; role: string; current: boolean }[];
    expect(companies).toHaveLength(2);
    expect(companies.filter((c) => c.current)).toEqual([{ name: "Lina's company", role: "member", current: true }]);
    expect(companies.find((c) => !c.current)).toMatchObject({ name: "Omar's company", role: "admin" });
    // No company IDs reach the model, and the way to switch is to reconnect.
    expect(JSON.stringify(result)).not.toContain(owner.orgId);
    expect(textOf(result)).toContain("reconnect");
  });
});

describe("remove_company_member", () => {
  it("removes a member, who is refused on their very next call", async () => {
    const admin = await companyUser("Sana");
    const person = await signUp("Tariq");
    await admin.call("add_company_member", { email: person.email });
    const asPerson = await inCompany(person.email, admin.orgId);
    expect((await asPerson.call("describe_schema", {})).isError).toBeFalsy();

    const result = await admin.call("remove_company_member", { email: person.email.toUpperCase() });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ email: person.email.toUpperCase(), removed: true });

    // The same token, still within its life, is now refused before any tool runs.
    const refused = await exports.default.fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: { Host: "localhost", "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${asPerson.token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }),
    );
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain("no longer a member");
    // Their own company is untouched.
    expect((await mcpClient((request) => exports.default.fetch(request), person.token).call("describe_schema", {})).isError).toBeFalsy();
    // A second removal changes nothing.
    expect((await admin.call("remove_company_member", { email: person.email })).structuredContent).toMatchObject({ removed: false });
  });

  it("can't reach someone in another company, and says the same as for an unknown email", async () => {
    const admin = await companyUser("Umar");
    const other = await companyUser("Vera");
    const foreign = await admin.call("remove_company_member", { email: other.email });
    const unknown = await admin.call("remove_company_member", { email: "nobody@example.com" });
    expect(foreign.structuredContent).toMatchObject({ removed: false });
    expect(textOf(foreign)).toBe(textOf(unknown).replace("nobody@example.com", other.email));
    // Vera is still the admin of her own company.
    expect((await other.call("list_company_members", {})).isError).toBeFalsy();
  });

  it("refuses a member, an admin removing themselves, and an argument naming a user", async () => {
    const admin = await companyUser("Wajid");
    const member = await signUp("Yusra");
    await admin.call("add_company_member", { email: member.email });
    const asMember = await inCompany(member.email, admin.orgId);

    const byMember = await asMember.call("remove_company_member", { email: admin.email });
    expect(byMember.isError).toBe(true);
    expect(textOf(byMember)).toContain("Forbidden (403)");

    const self = await admin.call("remove_company_member", { email: admin.email });
    expect(self.isError).toBe(true);
    expect(textOf(self)).toContain("can't remove yourself");

    const withId = await admin.call("remove_company_member", { email: member.email, user_id: member.userId });
    expect(withId.isError).toBe(true);
    // Both are still there.
    expect((await asMember.call("describe_schema", {})).isError).toBeFalsy();
    expect((await admin.call("list_company_members", {})).structuredContent?.members).toHaveLength(2);
  });
});
