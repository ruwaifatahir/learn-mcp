import { env, exports } from "cloudflare:workers";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyDemoData } from "../../scripts/seed.ts";
import type { TenantContext } from "../../src/tenant";
import { forTenant } from "../../src/db";
import { mcpClient, READ_CALLS, signUp, textOf, type ToolResult } from "../setup/mcp";
import { loadPolicies } from "../setup/search";

// The data matrix (book lesson 19.12): act as one company against every table
// and every tool, and check it sees its own rows and none of anyone else's.
//
// Three companies:
// - A has the demo data (421 orders).
// - B has one small order of its own, with names A never uses.
// - E has nothing.
// Every check runs as the connector role through Hyperdrive, so row-level
// security is in force, exactly as in production.

async function companyUser(name: string) {
  const user = await signUp(name);
  const caller: TenantContext = { userId: user.userId, orgId: user.orgId, role: "admin", tier: "shared", database: null, requestId: crypto.randomUUID() };
  return { ...user, caller, ...mcpClient((request) => exports.default.fetch(request), user.token) };
}

type Company = Awaited<ReturnType<typeof companyUser>>;
let a: Company;
let b: Company;
let e: Company;
let owner: pg.Client;

// Text that only A's data contains, and text that only B's does. A's is read
// from its rows below: every customer, email, city, product and category.
// "SO-1" starts every demo order number; "2025-12" is A's first month.
let markersOfA: string[] = ["SO-1", "2025-12", "alice-"];
const markersOfB = ["Bob Customer", "bob.customer@example.com", "Quetta", "Bob Widget", "Bob Category", "SO-B1", "bob-"];

const TABLES = ["categories", "customers", "products", "orders", "order_items", "staging.flat_sales"];

beforeAll(async () => {
  [a, b, e] = await Promise.all([companyUser("Alice"), companyUser("Bob"), companyUser("Eve")]);
  // Test data goes in as this run's owner (a superuser locally, so it can
  // write any company's rows).
  owner = new pg.Client({ connectionString: env.TEST_OWNER_DATABASE_URL });
  owner.on("error", () => {}); // see src/db.ts
  await owner.connect();
  await copyDemoData(owner, a.orgId);
  // A's policies and product embeddings, so the search tools have A's data to find.
  await loadPolicies(owner, a.orgId, "dunes");
  for (const sql of [
    "INSERT INTO categories (org_id, category_id, name) VALUES ($1, 1, 'Bob Category')",
    "INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 1, 'Bob Customer', 'bob.customer@example.com', 'Quetta')",
    "INSERT INTO products (org_id, product_id, category_id, name, price) VALUES ($1, 1, 1, 'Bob Widget', 99)",
    "INSERT INTO orders (org_id, order_id, order_number, customer_id, order_date) VALUES ($1, 1, 'SO-B1', 1, '2026-11-15')",
    "INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 1, 1, 2, 99)",
    `INSERT INTO staging.flat_sales (org_id, order_number, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
     VALUES ($1, 'SO-B1', '2026-11-15', 'Bob Customer', 'bob.customer@example.com', 'Quetta', 'Bob Widget', 'Bob Category', '99.00', '2')`,
  ]) {
    await owner.query(sql, [b.orgId]);
  }
  const { rows } = await owner.query<{ marker: string }>(
    `SELECT name AS marker FROM customers WHERE org_id = $1 UNION SELECT email FROM customers WHERE org_id = $1
     UNION SELECT city FROM customers WHERE org_id = $1 UNION SELECT name FROM products WHERE org_id = $1
     UNION SELECT name FROM categories WHERE org_id = $1`,
    [a.orgId],
  );
  markersOfA = [...markersOfA, ...rows.map((row) => row.marker)];
});

afterAll(async () => {
  await owner.end();
});

/** Fails if `result` (its text and its structured content) contains any of `markers`. */
function expectNoneOf(markers: string[], result: unknown, label: string) {
  const json = JSON.stringify(result);
  for (const marker of markers) expect(json, `${label} shows "${marker}"`).not.toContain(marker);
}

describe("the matrix, table by table, as the connector role", () => {
  // Deliberately no org_id filter in these queries: row-level security alone
  // decides what each company sees.
  const countRows = (table: string) =>
    `SELECT count(*)::int AS rows, count(*) FILTER (WHERE org_id IS DISTINCT FROM current_setting('app.tenant_id', true))::int AS others FROM ${table}`;

  it("A sees all its own rows, B only its own one row, E none, and nobody another company's", async () => {
    for (const table of TABLES) {
      const [ofA, ofB, ofE] = await Promise.all(
        [a, b, e].map((company) => forTenant(company.caller, async (client) => (await client.query(countRows(table))).rows[0])),
      );
      expect(ofA.rows, table).toBeGreaterThan(0);
      expect(ofA.others, table).toBe(0);
      expect(ofB, table).toEqual({ rows: 1, others: 0 });
      expect(ofE, table).toEqual({ rows: 0, others: 0 });
    }
  });

  it("with no company set, sees nothing at all (fails closed)", async () => {
    // A bare connection, as a query outside forTenant would have.
    const client = new pg.Client({ connectionString: env.HYPERDRIVE.connectionString });
    client.on("error", () => {});
    await client.connect();
    try {
      for (const table of TABLES) {
        const { rows } = await client.query(`SELECT count(*)::int AS n FROM ${table}`);
        expect(rows[0], table).toEqual({ n: 0 });
      }
    } finally {
      await client.end();
    }
  });

  it("B can't write a row for A into any table (WITH CHECK)", async () => {
    // Each insert names A's company. Only the policy's WITH CHECK stops it:
    // the parent rows it points at exist, because foreign-key checks skip
    // row-level security.
    const inserts = {
      categories: "INSERT INTO categories (org_id, name) VALUES ($1, 'Planted by B')",
      customers: "INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Planted by B', 'planted@example.com', 'Quetta')",
      products: "INSERT INTO products (org_id, category_id, name, price) VALUES ($1, 1, 'Planted by B', 1)",
      orders: "INSERT INTO orders (org_id, order_number, customer_id, order_date) VALUES ($1, 'SO-PLANTED', 1, '2026-12-01')",
      order_items: "INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 2, 11, 1, 1)",
    };
    for (const [table, sql] of Object.entries(inserts)) {
      await expect(forTenant(b.caller, (client) => client.query(sql, [a.orgId]), { readOnly: false }), table).rejects.toThrow(
        "row-level security",
      );
    }
  });

  it("B can't change or delete A's rows: they match nothing", async () => {
    for (const table of TABLES.slice(0, 5)) {
      const changed = await forTenant(
        b.caller,
        async (client) => {
          const updated = await client.query(`UPDATE ${table} SET org_id = org_id WHERE org_id = $1`, [a.orgId]);
          const deleted = await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [a.orgId]);
          return { updated: updated.rowCount, deleted: deleted.rowCount };
        },
        { readOnly: false },
      );
      expect(changed, table).toEqual({ updated: 0, deleted: 0 });
    }
  });
});

describe("the matrix, tool by tool, through /mcp", () => {
  it("every read tool answers A from A's data, B from B's, and E with nothing, never mixing them", async () => {
    for (const [tool, args] of [...READ_CALLS, ["list_company_members", {}] as [string, Record<string, unknown>]]) {
      const label = `${tool} ${JSON.stringify(args)}`;
      const [ofA, ofB, ofE] = await Promise.all([a.call(tool, args), b.call(tool, args), e.call(tool, args)]);
      expectNoneOf(markersOfB, ofA, `A's ${label}`);
      expectNoneOf(markersOfA, ofB, `B's ${label}`);
      expectNoneOf([...markersOfA, ...markersOfB], ofE, `E's ${label}`);
      // A has data, so its answer must differ from the empty company's. This
      // catches a query that sees nothing, for example one run outside
      // forTenant, where no company is set. The one exception is
      // inactive_customers: it counts back 90 days from today, and while every
      // demo customer has ordered in that window (true in December 2026), A's
      // honest answer is the same empty list as E's.
      if (label !== 'answer_business_question {"question":"inactive_customers"}') {
        expect(ofA, `A's ${label} is the same as an empty company's`).not.toEqual(ofE);
      }
    }
  });

  it("gives B exactly its own totals, with nothing of A's added in", async () => {
    const schema = await b.call("describe_schema", {});
    for (const table of schema.structuredContent!.tables as { name: string; rowsForYourCompany: number }[]) {
      expect(table.rowsForYourCompany, table.name).toBe(1);
    }
    const average = await b.call("answer_business_question", { question: "average_order_value" });
    expect((average.structuredContent!.rows as object[])[0]).toMatchObject({ orders: 1, revenue: 198 });
    const summary = await b.call("get_sales_summary", { group_by: "month" });
    expect(summary.structuredContent!.totals).toEqual({ groups: 1, orders: 1, units: 2, revenue: 198 });
    const orders = await b.call("list_orders", {});
    expect(orders.structuredContent!.matching_orders).toBe(1);
  });

  it("never mixes the companies' answers when their calls run at the same time", async () => {
    const results = await Promise.all(Array.from({ length: 10 }, () => [a.call("list_orders", {}), b.call("list_orders", {})]).flat());
    results.forEach((result, i) => expectNoneOf(i % 2 ? markersOfA : markersOfB, result, `concurrent call ${i}`));
  });

  it("gives the same 'not found' for A's customer or product as for one that doesn't exist", async () => {
    const reply = async (customer: string, product: string) => {
      const result: ToolResult = await b.call("create_order", { customer, items: [{ product, quantity: 1 }] });
      expect(result.isError).toBe(true);
      return textOf(result);
    };
    // Only the name typed differs, so the replies match once it is taken out.
    expect((await reply("Chai Corner", "Bob Widget")).replace("Chai Corner", "?")).toBe(
      (await reply("No Such Shop", "Bob Widget")).replace("No Such Shop", "?"),
    );
    expect((await reply("Bob Customer", "Butter 200g")).replace("Butter 200g", "?")).toBe(
      (await reply("Bob Customer", "No Such Thing")).replace("No Such Thing", "?"),
    );
  });

  it("writes B's new order for B only (run last: it adds an SO-1001 to B)", async () => {
    const counts = async () =>
      (await owner.query("SELECT org_id, count(*)::int AS orders FROM orders WHERE org_id IN ($1, $2) GROUP BY org_id ORDER BY orders", [a.orgId, b.orgId])).rows;
    const before = await a.call("list_orders", {});
    const created = await b.call("create_order", { customer: "Bob Customer", items: [{ product: "Bob Widget", quantity: 3 }] });
    expect(created.isError).toBeFalsy();
    expect(await counts()).toEqual([{ org_id: b.orgId, orders: 2 }, { org_id: a.orgId, orders: 421 }]);
    expect(await a.call("list_orders", {})).toEqual(before);
  });
});
