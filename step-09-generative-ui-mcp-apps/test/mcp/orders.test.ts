import { env } from "cloudflare:workers";
import pg from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { copyDemoData } from "../../scripts/seed.ts";
import { call, testUser, textOf } from "../setup/mcp";

// list_orders and get_sales_summary, called through /mcp as a signed-in user
// whose company has the demo data (421 orders, 12 months, 12 products,
// 12 customers), checked against hand-written SQL run as the owner.

type Order = { order_number: string; order_date: string; customer: string; city: string; lines: number; units: number; total: number };
type ListResult = { orders: Order[]; matching_orders: number; next_cursor?: string };
type Totals = { groups: number; orders: number; units: number; revenue: number };
type SummaryResult = { group_by: string; groups: Record<string, string | number>[]; totals: Totals };

let owner: pg.Client;
let demoRevenue: number;

/** One number from hand-written SQL, for the demo company's copy in this test's company. */
async function count(sql: string): Promise<number> {
  const { rows } = await owner.query<{ n: number }>(sql, [testUser.orgId]);
  return rows[0]!.n;
}

beforeAll(async () => {
  owner = new pg.Client({ connectionString: env.TEST_OWNER_DATABASE_URL });
  owner.on("error", () => {}); // see src/db.ts
  await owner.connect();
  await copyDemoData(owner, testUser.orgId);
  const { rows } = await owner.query<{ total: number }>("SELECT sum(unit_price * quantity)::float8 AS total FROM order_items WHERE org_id = 'demo'");
  demoRevenue = rows[0]!.total;
  return () => owner.end();
});

async function list(args: Record<string, unknown>): Promise<ListResult> {
  const result = await call("list_orders", args);
  expect(result.isError, textOf(result)).toBeFalsy();
  return result.structuredContent as ListResult;
}

async function summary(args: Record<string, unknown>): Promise<SummaryResult> {
  const result = await call("get_sales_summary", args);
  expect(result.isError, textOf(result)).toBeFalsy();
  return result.structuredContent as SummaryResult;
}

describe("list_orders", () => {
  it("returns the first 20 orders, newest first, with a cursor for the next page", async () => {
    const page = await list({});
    expect(page.orders).toHaveLength(20);
    expect(page.matching_orders).toBe(421);
    expect(page.next_cursor).toEqual(expect.any(String));
    const dates = page.orders.map((o) => o.order_date);
    expect(dates).toEqual([...dates].sort().reverse());
  });

  it("pages through every order once, with no gaps or repeats, and ends with no cursor", async () => {
    let lastPage: ListResult | undefined;
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let calls = 0; calls < 20; calls++) {
      const page = await list({ limit: 50, ...(cursor ? { cursor } : {}) });
      seen.push(...page.orders.map((o) => o.order_number));
      lastPage = page;
      if (!page.next_cursor) break;
      cursor = page.next_cursor;
    }
    expect(seen).toHaveLength(421);
    expect(new Set(seen).size).toBe(421);
    expect(lastPage).not.toHaveProperty("next_cursor");
  });

  it("adds up each order's lines like the database does", async () => {
    const [first] = (await list({ limit: 1 })).orders;
    const { rows } = await owner.query<{ total: number; lines: number }>(
      `SELECT round(sum(i.unit_price * i.quantity), 2)::float8 AS total, count(*)::int AS lines
       FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
       WHERE o.org_id = $1 AND o.order_number = $2`,
      [testUser.orgId, first!.order_number],
    );
    expect(first).toMatchObject(rows[0]!);
  });

  it("filters by customer name, in any case", async () => {
    const page = await list({ customer: "chai", limit: 50 });
    expect(page.matching_orders).toBe(49);
    expect(new Set(page.orders.map((o) => o.customer))).toEqual(new Set(["Chai Corner"]));
  });

  it("filters by a product on the order", async () => {
    const page = await list({ product: "coffee" });
    expect(page.matching_orders).toBe(
      await count(
        `SELECT count(DISTINCT i.order_id)::int AS n FROM order_items i
         JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
         WHERE i.org_id = $1 AND p.name ILIKE '%coffee%'`,
      ),
    );
    expect(page.matching_orders).toBeGreaterThan(0);
  });

  it("filters by date range, both ends included", async () => {
    const page = await list({ date_from: "2026-03-01", date_to: "2026-03-31", limit: 50 });
    expect(page.matching_orders).toBe(
      await count("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_date BETWEEN '2026-03-01' AND '2026-03-31'"),
    );
    for (const o of page.orders) expect(o.order_date.startsWith("2026-03")).toBe(true);
  });

  it("treats % and _ in a filter as plain text, not wildcards", async () => {
    const page = await list({ customer: "%" });
    expect(page).toEqual({ orders: [], matching_orders: 0 });
  });

  it("says plainly when nothing matches", async () => {
    const result = await call("list_orders", { date_from: "2020-01-01", date_to: "2020-12-31" });
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toContain("No orders match");
  });

  it("refuses a made-up cursor, backwards dates and oversized pages with a clear error", async () => {
    const badCursor = await call("list_orders", { cursor: "not-a-cursor" });
    expect(badCursor.isError).toBe(true);
    expect(textOf(badCursor)).toContain("without a cursor");

    const backwards = await call("list_orders", { date_from: "2026-05-01", date_to: "2026-04-01" });
    expect(backwards.isError).toBe(true);
    expect(textOf(backwards)).toContain("after date_to");

    const tooBig = await call("list_orders", { limit: 500 });
    expect(tooBig.isError).toBe(true);
  });
});

describe("get_sales_summary", () => {
  it("totals by month: twelve months that add up to the company's total", async () => {
    const result = await summary({ group_by: "month" });
    expect(result.groups.map((g) => g.month)).toEqual([
      "2025-12", "2026-01", "2026-02", "2026-03", "2026-04", "2026-05",
      "2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11",
    ]);
    expect(result.totals).toMatchObject({ orders: 421, groups: 12 });
    expect(result.totals.revenue).toBeCloseTo(demoRevenue, 2);
    expect(result.groups.reduce((sum, g) => sum + Number(g.revenue), 0)).toBeCloseTo(demoRevenue, 2);
  });

  it("lists the most recent months when limited", async () => {
    const result = await summary({ group_by: "month", limit: 3 });
    expect(result.groups.map((g) => g.month)).toEqual(["2026-09", "2026-10", "2026-11"]);
    expect(result.totals.groups).toBe(12);
    expect(textOf(await call("get_sales_summary", { group_by: "month", limit: 3 }))).toContain("the latest 3 of 12 months");
  });

  it("lists the top products, but keeps the totals over all of them", async () => {
    const result = await summary({ group_by: "product", limit: 5 });
    expect(result.groups).toHaveLength(5);
    expect(result.totals).toMatchObject({ orders: 421, groups: 12 });
    const revenues = result.groups.map((g) => Number(g.revenue));
    expect(revenues).toEqual([...revenues].sort((a, b) => b - a));
    // It agrees with answer_business_question's top_products.
    const top = await call("answer_business_question", { question: "top_products" });
    const topFive = (top.structuredContent!.rows as Record<string, unknown>[]).slice(0, 5);
    expect(result.groups.map((g) => [g.product, g.revenue])).toEqual(topFive.map((p) => [p.product, p.revenue]));
    expect(textOf(await call("get_sales_summary", { group_by: "product", limit: 5 }))).toContain("the top 5 of 12 products");
  });

  it("totals by customer for a date range, and the customers' orders add up to the total", async () => {
    const result = await summary({ group_by: "customer", date_from: "2026-06-01", date_to: "2026-08-31", limit: 50 });
    const orders = await count("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND order_date BETWEEN '2026-06-01' AND '2026-08-31'");
    expect(result.totals.orders).toBe(orders);
    // Each order has one customer, so the groups split the orders exactly.
    expect(result.groups.reduce((sum, g) => sum + Number(g.orders), 0)).toBe(orders);
  });

  it("says plainly when there were no sales in the range", async () => {
    const result = await call("get_sales_summary", { group_by: "month", date_from: "2020-01-01", date_to: "2020-12-31" });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ groups: [], totals: { orders: 0, revenue: 0, groups: 0 } });
    expect(textOf(result)).toContain("No sales");
  });

  it("only groups by month, product or customer", async () => {
    const result = await call("get_sales_summary", { group_by: "city" });
    expect(result.isError).toBe(true);
  });
});
