import { env } from "cloudflare:workers";
import pg from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { copyDemoData } from "../../scripts/seed.ts";
import { call, testUser, textOf } from "../setup/mcp";

// The sales tools, called through /mcp as a signed-in user whose company has
// the demo data (copied in with the real seed script), against real Postgres.

type Row = Record<string, string | number>;

let demoRevenue: number;

beforeAll(async () => {
  const client = new pg.Client({ connectionString: env.TEST_OWNER_DATABASE_URL });
  client.on("error", () => {}); // see src/db.ts
  await client.connect();
  try {
    await copyDemoData(client, testUser.orgId);
    // The expected total, worked out by hand-written SQL rather than by the tool.
    const { rows } = await client.query<{ total: number }>("SELECT sum(unit_price * quantity)::float8 AS total FROM order_items WHERE org_id = 'demo'");
    demoRevenue = rows[0]!.total;
  } finally {
    await client.end();
  }
});

const ask = async (question: string) => {
  const result = await call("answer_business_question", { question });
  expect(result.isError, textOf(result)).toBeFalsy();
  return result.structuredContent!.rows as Row[];
};

describe("describe_schema", () => {
  it("lists the five tables with their keys and the caller's row counts", async () => {
    const result = await call("describe_schema", {});
    type Table = { name: string; rowsForYourCompany: number; keys: string[] };
    const tables = Object.fromEntries((result.structuredContent!.tables as Table[]).map((t) => [t.name, t]));
    expect(Object.keys(tables).sort()).toEqual(["categories", "customers", "order_items", "orders", "products"]);
    expect(tables.orders?.rowsForYourCompany).toBe(421);
    expect(tables.orders?.keys).toContain("PRIMARY KEY (org_id, order_id)");
    // The company is in every primary and foreign key.
    for (const table of Object.values(tables)) {
      const keys = table.keys.filter((k) => k.startsWith("PRIMARY KEY") || k.startsWith("FOREIGN KEY"));
      expect(keys.length).toBeGreaterThan(0);
      for (const key of keys) expect(key).toMatch(/^(PRIMARY KEY \(org_id, |FOREIGN KEY \(org_id, .*REFERENCES \w+\(org_id, )/);
    }
    expect(textOf(result)).toContain("order_items (1051 rows for your company)");
  });
});

describe("answer_business_question", () => {
  it("answers every one of the ten questions", async () => {
    const questions = [
      "monthly_revenue", "top_products", "top_customers", "revenue_by_category", "revenue_by_city",
      "average_order_value", "recent_orders", "inactive_customers", "price_changes", "slowest_products",
    ];
    for (const question of questions) await ask(question);
  });

  it("gives monthly revenue for twelve months that adds up to the company's total", async () => {
    const months = await ask("monthly_revenue");
    expect(months.map((m) => m.month)).toEqual([
      "2025-12", "2026-01", "2026-02", "2026-03", "2026-04", "2026-05",
      "2026-06", "2026-07", "2026-08", "2026-09", "2026-10", "2026-11",
    ]);
    expect(months.reduce((sum, m) => sum + Number(m.revenue), 0)).toBeCloseTo(demoRevenue, 2);
    expect(months.reduce((sum, m) => sum + Number(m.orders), 0)).toBe(421);
  });

  it("ranks the top 10 products by revenue", async () => {
    const products = await ask("top_products");
    expect(products).toHaveLength(10);
    const revenues = products.map((p) => Number(p.revenue));
    expect(revenues).toEqual([...revenues].sort((a, b) => b - a));
  });

  it("agrees with itself: category shares add up to 100 percent and the average order matches the total", async () => {
    const categories = await ask("revenue_by_category");
    expect(categories.reduce((sum, c) => sum + Number(c.share_percent), 0)).toBeCloseTo(100, 0);
    const [summary] = await ask("average_order_value");
    expect(summary).toMatchObject({ orders: 421 });
    expect(Number(summary!.revenue)).toBeCloseTo(demoRevenue, 2);
  });

  it("finds the coffee that was sold at the old price", async () => {
    const changes = await ask("price_changes");
    expect(changes).toEqual([
      { product: "Ground Coffee 500g", catalog_price: 2650, lowest_sold_price: 2400, highest_sold_price: 2650, lines_at_other_price: expect.any(Number) },
    ]);
  });

  it("only takes one of the named questions, never SQL", async () => {
    const result = await call("answer_business_question", { question: "SELECT * FROM orders" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("monthly_revenue");
  });
});

describe("compare_designs", () => {
  const compare = async (question: string) => {
    const result = await call("compare_designs", { question });
    expect(result.isError, textOf(result)).toBeFalsy();
    return result.structuredContent!.rows as Row[];
  };

  it("shows how far the flat sheet's total revenue is short, and why", async () => {
    const [totals] = await compare("total_revenue");
    expect(totals).toMatchObject({ flat_rows: 1045, normalized_order_lines: 1051, flat_rows_with_several_values: 6 });
    expect(Number(totals!.normalized_revenue)).toBeCloseTo(demoRevenue, 2);
    expect(Number(totals!.flat_is_short_by)).toBeGreaterThan(0);
    expect(Number(totals!.flat_revenue) + Number(totals!.flat_is_short_by)).toBeCloseTo(demoRevenue, 2);
  });

  it("finds the invented categories, the repeated customers and the coffee's two prices", async () => {
    const categories = await compare("revenue_by_category");
    expect(categories.some((r) => String(r.finding).startsWith("not a real category"))).toBe(true);

    const customers = await compare("customers");
    expect(customers.find((r) => r.customer === "Chai Corner")).toMatchObject({
      flat_rows_repeating_details: 120,
      normalized_orders: 49,
      finding: "details stored 120 times in the flat sheet, once when normalized",
    });

    // Margalla Foods moved (db/migrations/0005): the sheet has both cities.
    expect(customers.find((r) => r.customer === "Margalla Foods")).toMatchObject({
      flat_cities: 2,
      finding: "the flat copies disagree: an edit reached some rows and not others (update anomaly)",
    });

    const products = await compare("products");
    expect(String(products.find((r) => r.product === "Ground Coffee 500g")?.finding)).toContain("2 prices");
  });
});
