import { env, exports } from "cloudflare:workers";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyDemoData } from "../../scripts/seed.ts";
import { forTenant } from "../../src/db";
import type { TenantContext } from "../../src/tenant";
import { mcpClient, signUp, textOf } from "../setup/mcp";

// The tenant router (src/db.ts) against two real databases: the shared one,
// and a dedicated one for an enterprise company (HYPERDRIVE_RETAILER). The
// same tools, with the same arguments, must answer each company from its own
// database, and the tools never say or know which one that was.

type Row = Record<string, string | number>;

async function companyUser(name: string) {
  const user = await signUp(name);
  return { ...user, ...mcpClient((request) => exports.default.fetch(request), user.token) };
}

/** An owner connection to one of this run's databases, for fixtures and checks. */
async function ownerOf(url: string) {
  const client = new pg.Client({ connectionString: url });
  client.on("error", () => {}); // see src/db.ts
  await client.connect();
  return client;
}

const countOrders = async (client: pg.Client, orgId: string) =>
  (await client.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).rows[0]!.n;

let shared: pg.Client;
let retailerDb: pg.Client;
let retailer: Awaited<ReturnType<typeof companyUser>>;
let distributor: Awaited<ReturnType<typeof companyUser>>;

beforeAll(async () => {
  shared = await ownerOf(env.TEST_OWNER_DATABASE_URL);
  retailerDb = await ownerOf(env.TEST_RETAILER_OWNER_DATABASE_URL);
  retailer = await companyUser("Rita");
  distributor = await companyUser("Dev");

  // The operator moves Rita's company to its own database (the step in
  // .env.example), then loads its data there. Dev's company stays shared.
  await shared.query("INSERT INTO tenants (org_id, tier, database) VALUES ($1, 'enterprise', 'HYPERDRIVE_RETAILER')", [retailer.orgId]);
  await copyDemoData(retailerDb, retailer.orgId);
  await copyDemoData(shared, distributor.orgId);
});

afterAll(async () => {
  await shared?.end();
  await retailerDb?.end();
});

describe("the tenant router", () => {
  it("answers each company from its own database, with the same tool and arguments", async () => {
    for (const company of [retailer, distributor]) {
      const result = await company.call("answer_business_question", { question: "average_order_value" });
      expect(result.isError).toBeFalsy();
      expect((result.structuredContent!.rows as Row[])[0]).toMatchObject({ orders: 421 });
      // Nothing in the answer says which database it came from.
      expect(textOf(result)).not.toMatch(/enterprise|dedicated|shared|HYPERDRIVE/i);
    }
    // The retailer's rows are only in its own database, the distributor's only in the shared one.
    expect(await countOrders(retailerDb, retailer.orgId)).toBe(421);
    expect(await countOrders(shared, retailer.orgId)).toBe(0);
    expect(await countOrders(shared, distributor.orgId)).toBe(421);
    expect(await countOrders(retailerDb, distributor.orgId)).toBe(0);
  });

  it("writes an enterprise company's new order to its own database only", async () => {
    const created = await retailer.call("create_order", {
      customer: "chai corner",
      items: [{ product: "Basmati Rice 5kg", quantity: 1 }],
    });
    expect(created.isError).toBeFalsy();
    expect(await countOrders(retailerDb, retailer.orgId)).toBe(422);
    expect(await countOrders(shared, retailer.orgId)).toBe(0);
  });

  it("offers both companies exactly the same tools", async () => {
    const names = async (company: typeof retailer) =>
      (await company.rpc<{ tools: { name: string }[] }>("tools/list")).tools.map((t) => t.name).sort();
    expect(await names(retailer)).toEqual(await names(distributor));
  });

  it("refuses, rather than falls back to the shared database, when the company's binding is missing", async () => {
    const lost = await companyUser("Lou");
    await copyDemoData(shared, lost.orgId); // data the shared database must NOT hand back
    await shared.query("INSERT INTO tenants (org_id, tier, database) VALUES ($1, 'enterprise', 'HYPERDRIVE_NOT_BOUND')", [lost.orgId]);
    const result = await lost.call("describe_schema", {});
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("could not be reached");
    expect(result.structuredContent).toBeUndefined();
  });
});

describe("the tenants table", () => {
  it("can't be changed by the server's connector, so no tool call can change a company's tier", async () => {
    const tenant: TenantContext = {
      orgId: distributor.orgId, userId: distributor.userId, role: "admin", tier: "shared", database: null, requestId: "req-router",
    };
    for (const sql of [
      "INSERT INTO tenants (org_id, tier, database) VALUES ($1, 'enterprise', 'HYPERDRIVE_RETAILER')",
      "UPDATE tenants SET tier = 'enterprise', database = 'HYPERDRIVE_RETAILER' WHERE org_id = $1",
      "DELETE FROM tenants WHERE org_id = $1",
    ]) {
      await expect(forTenant(tenant, (client) => client.query(sql, [tenant.orgId]), { readOnly: false }), sql).rejects.toThrow("permission denied");
    }
  });

  it("shows the connector only the row of the company set for the transaction", async () => {
    const tenant: TenantContext = {
      orgId: distributor.orgId, userId: distributor.userId, role: "member", tier: "shared", database: null, requestId: "req-router",
    };
    const { rows } = await forTenant(tenant, (client) => client.query("SELECT org_id FROM tenants"));
    expect(rows).toEqual([]); // Dev's company has no row; Rita's is not visible
  });

  it("refuses a row that names a database for a shared company, or none for an enterprise one", async () => {
    await expect(shared.query("INSERT INTO tenants VALUES ('x1', 'shared', 'HYPERDRIVE_RETAILER')")).rejects.toThrow("check constraint");
    await expect(shared.query("INSERT INTO tenants VALUES ('x2', 'enterprise', NULL)")).rejects.toThrow("check constraint");
    await expect(shared.query("INSERT INTO tenants VALUES ('x3', 'enterprise', 'not_a_binding')")).rejects.toThrow("check constraint");
  });
});

describe("migrations", () => {
  it("leave both databases at the same version", async () => {
    const versions = async (client: pg.Client) =>
      (await client.query<{ version: string }>("SELECT version FROM schema_migrations ORDER BY version")).rows.map((r) => r.version);
    expect(await versions(retailerDb)).toEqual(await versions(shared));
  });
});
