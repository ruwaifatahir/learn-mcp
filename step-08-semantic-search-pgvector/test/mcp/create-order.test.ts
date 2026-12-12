import { env } from "cloudflare:workers";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyDemoData } from "../../scripts/seed.ts";
import { call, testUser, textOf } from "../setup/mcp";

// create_order, called through /mcp as a signed-in user whose company has the
// demo data (orders SO-1001 to SO-1421), checked against the rows themselves,
// read as the owner. A file of its own, so the orders it creates don't change
// the counts other files expect.

type Created = {
  order_number: string;
  order_date: string;
  customer: string;
  lines: { product: string; quantity: number; unit_price: number; line_total: number }[];
  total: number;
};

let owner: pg.Client;

beforeAll(async () => {
  owner = new pg.Client({ connectionString: env.TEST_OWNER_DATABASE_URL });
  owner.on("error", () => {}); // see src/db.ts
  await owner.connect();
  await copyDemoData(owner, testUser.orgId);
});

afterAll(async () => {
  await owner.end();
});

async function orderCount(): Promise<number> {
  const { rows } = await owner.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [testUser.orgId]);
  return rows[0]!.n;
}

async function price(product: string): Promise<number> {
  const { rows } = await owner.query<{ price: number }>("SELECT price::float8 AS price FROM products WHERE org_id = $1 AND name = $2", [testUser.orgId, product]);
  return rows[0]!.price;
}

/** Calls create_order and expects a recoverable error that says `hint`, with nothing saved. */
async function refused(args: Record<string, unknown>, hint: string) {
  const before = await orderCount();
  const result = await call("create_order", args);
  expect(result.isError).toBe(true);
  expect(textOf(result)).toContain(hint);
  expect(await orderCount()).toBe(before);
}

describe("create_order", () => {
  it("saves the order and its lines at today's catalog prices, with the next order number", async () => {
    const result = await call("create_order", {
      customer: "chai corner", // any case
      order_date: "2026-11-30",
      items: [
        { product: "Basmati Rice 5kg", quantity: 3 },
        { product: "butter 200g", quantity: 10 },
      ],
    });
    expect(result.isError, textOf(result)).toBeFalsy();
    const order = result.structuredContent as Created;
    expect(order).toMatchObject({ order_number: "SO-1422", order_date: "2026-11-30", customer: "Chai Corner" });

    const rice = await price("Basmati Rice 5kg");
    const butter = await price("Butter 200g");
    expect(order.lines).toEqual([
      { product: "Basmati Rice 5kg", quantity: 3, unit_price: rice, line_total: rice * 3 },
      { product: "Butter 200g", quantity: 10, unit_price: butter, line_total: butter * 10 },
    ]);
    expect(order.total).toBeCloseTo(rice * 3 + butter * 10, 2);

    // The rows themselves, read as the owner.
    const { rows } = await owner.query(
      `SELECT p.name, i.quantity, i.unit_price::float8 AS unit_price
       FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
       JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
       WHERE o.org_id = $1 AND o.order_number = 'SO-1422' ORDER BY p.name`,
      [testUser.orgId],
    );
    expect(rows).toEqual([
      { name: "Basmati Rice 5kg", quantity: 3, unit_price: rice },
      { name: "Butter 200g", quantity: 10, unit_price: butter },
    ]);
  });

  it("keeps the price of the day of the sale when the catalog price changes later", async () => {
    const result = await call("create_order", { customer: "Chai Corner", items: [{ product: "Cooking Oil 5L", quantity: 1 }] });
    const order = result.structuredContent as Created;
    const before = order.lines[0]!.unit_price;
    await owner.query("UPDATE products SET price = price + 500 WHERE org_id = $1 AND name = 'Cooking Oil 5L'", [testUser.orgId]);
    const { rows } = await owner.query<{ unit_price: number }>(
      `SELECT i.unit_price::float8 AS unit_price FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
       WHERE o.org_id = $1 AND o.order_number = $2`,
      [testUser.orgId, order.order_number],
    );
    expect(rows).toEqual([{ unit_price: before }]);
  });

  it("dates the order today when no date is given, and finds the customer by email too", async () => {
    const customer = (await owner.query<{ email: string }>("SELECT email FROM customers WHERE org_id = $1 AND name = 'Chai Corner'", [testUser.orgId])).rows[0]!.email;
    const result = await call("create_order", { customer: customer.toUpperCase(), items: [{ product: "Butter 200g", quantity: 1 }] });
    expect(result.isError, textOf(result)).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ customer: "Chai Corner", order_date: new Date().toISOString().slice(0, 10) });
  });

  it("gives every order its own number when many are created at once", async () => {
    const results = await Promise.all(
      Array.from({ length: 8 }, () => call("create_order", { customer: "Chai Corner", items: [{ product: "Butter 200g", quantity: 1 }] })),
    );
    const numbers = results.map((r) => (r.structuredContent as Created).order_number);
    expect(new Set(numbers).size).toBe(8);
  });

  it("refuses an unknown product, and saves nothing of the order", async () => {
    await refused(
      { customer: "Chai Corner", items: [{ product: "Butter 200g", quantity: 1 }, { product: "Golden Teapot", quantity: 1 }] },
      'No product named "Golden Teapot" in your company',
    );
  });

  it("refuses an unknown customer", async () => {
    await refused({ customer: "Nobody Traders", items: [{ product: "Butter 200g", quantity: 1 }] }, 'No customer named "Nobody Traders"');
  });

  it("refuses the same product twice, a date in the future, and a bad quantity", async () => {
    await refused(
      { customer: "Chai Corner", items: [{ product: "Butter 200g", quantity: 1 }, { product: "BUTTER 200g", quantity: 2 }] },
      "appear more than once",
    );
    await refused({ customer: "Chai Corner", order_date: "2999-01-01", items: [{ product: "Butter 200g", quantity: 1 }] }, "in the future");
    await refused({ customer: "Chai Corner", items: [{ product: "Butter 200g", quantity: 0 }] }, "quantity");
    await refused({ customer: "Chai Corner", items: [] }, "items");
  });

  it("refuses arguments it doesn't know, such as a price or a company", async () => {
    await refused({ customer: "Chai Corner", items: [{ product: "Butter 200g", quantity: 1, unit_price: 1 }] }, "unit_price");
    await refused({ customer: "Chai Corner", orgId: "someone-else", items: [{ product: "Butter 200g", quantity: 1 }] }, "orgId");
  });
});
