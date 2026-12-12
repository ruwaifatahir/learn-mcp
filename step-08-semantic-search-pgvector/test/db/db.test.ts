import { describe, expect, it } from "vitest";
import type { TenantContext } from "../../src/tenant";
import { forTenant } from "../../src/db";

const caller: TenantContext = { userId: "user-1", orgId: "org-db-test", role: "member", tier: "shared", database: null, requestId: "req-db-test" };

describe("forTenant", () => {
  it("reaches this run's Postgres through the HYPERDRIVE binding, as the connector role", async () => {
    const { rows } = await forTenant(caller, (client) =>
      client.query<{ sum: number; role: string }>("SELECT $1::int + $2::int AS sum, current_user AS role", [2, 3]),
    );
    expect(rows).toEqual([{ sum: 5, role: "stockroom_connector" }]);
  });

  it("sets the caller's company for the transaction, and a 5 second limit on each query", async () => {
    const { rows } = await forTenant(caller, (client) =>
      client.query<{ tenant: string; timeout: string }>(
        "SELECT current_setting('app.tenant_id', true) AS tenant, current_setting('statement_timeout') AS timeout",
      ),
    );
    expect(rows).toEqual([{ tenant: "org-db-test", timeout: "5s" }]);
  });

  it("releases the connection even when the work fails", async () => {
    await expect(forTenant(caller, (client) => client.query("SELECT * FROM no_such_table"))).rejects.toThrow("no_such_table");
    // A failed query didn't leave anything broken: the next call works.
    const { rows } = await forTenant(caller, (client) => client.query("SELECT 1 AS one"));
    expect(rows).toEqual([{ one: 1 }]);
  });

  it("saves nothing of a write transaction that fails halfway", async () => {
    const count = () =>
      forTenant(caller, async (client) => (await client.query<{ n: number }>("SELECT count(*)::int AS n FROM categories WHERE org_id = $1", [caller.orgId])).rows[0]!.n);
    const before = await count();
    await expect(
      forTenant(
        caller,
        async (client) => {
          await client.query("INSERT INTO categories (org_id, name) VALUES ($1, 'Half-done')", [caller.orgId]);
          throw new Error("something failed after the first write");
        },
        { readOnly: false },
      ),
    ).rejects.toThrow("something failed");
    // The first insert was rolled back with the rest.
    expect(await count()).toBe(before);
  });

  it("refuses any write by default, because most tools only read", async () => {
    await expect(forTenant(caller, (client) => client.query("DELETE FROM orders"))).rejects.toThrow("read-only transaction");
  });

  it("can't change the schema even in a write transaction: the connector role has no right to", async () => {
    await expect(
      forTenant(caller, (client) => client.query("CREATE TABLE sneaky (id int)"), { readOnly: false }),
    ).rejects.toThrow("permission denied");
    await expect(
      forTenant(caller, (client) => client.query("ALTER TABLE orders ADD COLUMN sneaky int"), { readOnly: false }),
    ).rejects.toThrow("must be owner");
  });
});
