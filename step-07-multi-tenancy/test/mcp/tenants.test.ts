import { env, exports } from "cloudflare:workers";
import pg from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { copyDemoData } from "../../scripts/seed.ts";
import { mcpClient, signUp, textOf } from "../setup/mcp";

// Two companies in one database. Only company A gets sales data. Every sales
// tool must answer each company from its own rows only: B sees nothing of A's
// (or of the demo company's, or of any other test's company in this run's
// shared database), and A sees exactly its own total.

type Row = Record<string, string | number>;

async function companyUser(name: string) {
  const user = await signUp(name);
  return { ...user, ...mcpClient((request) => exports.default.fetch(request), user.token) };
}

let a: Awaited<ReturnType<typeof companyUser>>;
let b: Awaited<ReturnType<typeof companyUser>>;
let demoRevenue: number;

beforeAll(async () => {
  a = await companyUser("Alice");
  b = await companyUser("Bob");
  const client = new pg.Client({ connectionString: env.TEST_OWNER_DATABASE_URL });
  client.on("error", () => {}); // see src/db.ts
  await client.connect();
  try {
    await copyDemoData(client, a.orgId);
    const { rows } = await client.query<{ total: number }>("SELECT sum(unit_price * quantity)::float8 AS total FROM order_items WHERE org_id = 'demo'");
    demoRevenue = rows[0]!.total;
  } finally {
    await client.end();
  }
});

describe("each company sees only its own sales", () => {
  it("are two different companies", () => {
    expect(a.orgId).not.toBe(b.orgId);
  });

  it("answers company A from A's rows alone", async () => {
    const result = await a.call("answer_business_question", { question: "average_order_value" });
    const [summary] = result.structuredContent!.rows as Row[];
    // Exactly one copy of the demo data: no other company's orders added in.
    expect(summary).toMatchObject({ orders: 421 });
    expect(Number(summary!.revenue)).toBeCloseTo(demoRevenue, 2);
  });

  it("gives company B none of A's data, from any sales tool", async () => {
    // Every question but average_order_value (checked below) lists rows, and B has none.
    for (const question of [
      "monthly_revenue", "top_products", "top_customers", "revenue_by_category", "revenue_by_city",
      "recent_orders", "inactive_customers", "price_changes", "slowest_products",
    ]) {
      const result = await b.call("answer_business_question", { question });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent!.rows, question).toEqual([]);
      // Empty is an answer, and the text says so rather than hinting at a fault.
      expect(textOf(result)).toContain("that is the answer, not an error");
    }
    const [summary] = (await b.call("answer_business_question", { question: "average_order_value" })).structuredContent!.rows as Row[];
    expect(summary).toEqual({ orders: 0, revenue: 0, average_order_value: 0, average_lines_per_order: 0 });

    const schema = await b.call("describe_schema", {});
    for (const table of schema.structuredContent!.tables as { rowsForYourCompany: number }[]) expect(table.rowsForYourCompany).toBe(0);

    const compare = await b.call("compare_designs", { question: "customers" });
    expect(compare.isError).toBe(true);
    expect(textOf(compare)).toContain("nothing to compare");
    // Not one of A's customers appears anywhere in B's answers.
    expect(textOf(compare)).not.toContain("Chai Corner");
  });

  it("can't be pointed at another company through the arguments", async () => {
    // The company comes only from the token; an extra argument is ignored or refused, never used.
    const result = await b.call("answer_business_question", { question: "top_customers", orgId: a.orgId });
    expect(result.structuredContent?.rows ?? []).toEqual([]);
  });
});
