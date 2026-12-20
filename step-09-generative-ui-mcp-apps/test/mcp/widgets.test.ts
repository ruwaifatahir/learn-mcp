import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { env } from "cloudflare:workers";
import pg from "pg";
import { beforeAll, describe, expect, it } from "vitest";
import { copyDemoData } from "../../scripts/seed.ts";
import { call, rpc, testUser, textOf } from "../setup/mcp";

// The MCP Apps widgets (step 9): the ui:// pages, the tools that point to
// them, and open_order_form. Which company each widget's data belongs to is
// proved in test/tenancy/cross-tenant.test.ts; here, that the screens are
// wired up the way the MCP Apps standard says, and that each result has the
// shape its widget reads.

type Resource = { uri: string; name: string; mimeType?: string };
// The three widget pages (src/widgets.ts), and the most the order form lists (src/orders.ts).
const PAGES = ["ui://stockroom/order-form-v2.html", "ui://stockroom/orders-table-v2.html", "ui://stockroom/sales-chart-v4.html"];
const ORDER_FORM_LIMIT = 200;

type OrderForm = {
  customers: { name: string; email: string }[];
  products: { name: string; price: number }[];
  truncated: boolean;
  prefill: { customer_email?: string; items: { product: string; quantity: number }[]; left_out: number };
};
const formOf = (result: { structuredContent?: unknown }) => result.structuredContent as OrderForm;

type Tool = { name: string; _meta?: { ui?: { resourceUri?: string }; "ui/resourceUri"?: string } };

let owner: pg.Client;

beforeAll(async () => {
  owner = new pg.Client({ connectionString: env.TEST_OWNER_DATABASE_URL });
  owner.on("error", () => {}); // see src/db.ts
  await owner.connect();
  await copyDemoData(owner, testUser.orgId);
  return () => owner.end();
});

describe("widget resources", () => {
  it("lists the three widgets as MCP Apps pages", async () => {
    const { resources } = await rpc<{ resources: Resource[] }>("resources/list");
    expect(resources.map((r) => r.uri).sort()).toEqual(PAGES);
    for (const resource of resources) expect(resource.mimeType, resource.uri).toBe(RESOURCE_MIME_TYPE);
  });

  for (const uri of PAGES) {
    it(`serves ${uri} as one self-contained page`, async () => {
      // The URI goes in the Mcp-Name header too, as the spec asks for a read.
      const { contents } = await rpc<{ contents: { uri: string; mimeType: string; text: string }[] }>("resources/read", { uri }, uri);
      expect(contents).toHaveLength(1);
      const [page] = contents;
      expect(page!.mimeType).toBe(RESOURCE_MIME_TYPE);
      expect(page!.text).toMatch(/^<!doctype html>/i);
      // The host's sandbox blocks loading anything from elsewhere: a script,
      // stylesheet or font left outside the page would leave an empty box.
      expect(page!.text).not.toMatch(/<script[^>]+\bsrc=/i);
      expect(page!.text).not.toMatch(/<link[^>]+\bhref=/i);
      expect(page!.text).not.toMatch(/url\(\s*["']?(https?:)?\/\//i);
      // No company's data in a page: the same HTML is served to everyone.
      expect(page!.text).not.toContain(testUser.orgId);
    });
  }
});

describe("tools with a widget", () => {
  it("point list_orders, get_sales_summary and open_order_form at their widgets, and no other tool at any", async () => {
    const { tools } = await rpc<{ tools: Tool[] }>("tools/list");
    const pointers = Object.fromEntries(tools.filter((t) => t._meta?.ui?.resourceUri).map((t) => [t.name, t._meta!.ui!.resourceUri]));
    expect(pointers).toEqual({
      list_orders: "ui://stockroom/orders-table-v2.html",
      get_sales_summary: "ui://stockroom/sales-chart-v4.html",
      open_order_form: "ui://stockroom/order-form-v2.html",
    });
  });

  // Claude and ChatGPT cut a tool result off at about 150,000 characters, and
  // the widget then gets a placeholder instead of data (an error box). So the
  // biggest page list_orders can give (50 orders) must stay well under the
  // skill's budget of 130,000, even with names far longer than real ones.
  it("keeps the biggest list_orders page far below the hosts' size limit", async () => {
    const long = "W".repeat(200);
    const { rows } = await owner.query<{ customer_id: number }>(
      "INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, $3, $4) RETURNING customer_id",
      [testUser.orgId, `${long} Traders`, `${"w".repeat(180)}@example.com`, long],
    );
    const customerId = rows[0]!.customer_id;
    try {
      // 50 newest orders for that customer, each with one line (list_orders shows orders that have lines).
      await owner.query(
        `WITH o AS (
           INSERT INTO orders (org_id, order_number, customer_id, order_date)
           SELECT $1, 'SO-LONG-' || n, $2, DATE '2026-12-01' FROM generate_series(1, 50) AS n
           RETURNING order_id
         )
         INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
         SELECT $1, o.order_id, p.product_id, 9999, 99999.99
         FROM o, (SELECT product_id FROM products WHERE org_id = $1 ORDER BY product_id LIMIT 1) p`,
        [testUser.orgId, customerId],
      );
      const result = await call("list_orders", { limit: 50 });
      expect((result.structuredContent as { orders: unknown[] }).orders).toHaveLength(50);
      expect(JSON.stringify(result).length).toBeLessThan(130_000);
    } finally {
      await owner.query("DELETE FROM order_items WHERE org_id = $1 AND order_id IN (SELECT order_id FROM orders WHERE org_id = $1 AND customer_id = $2)", [testUser.orgId, customerId]);
      await owner.query("DELETE FROM orders WHERE org_id = $1 AND customer_id = $2", [testUser.orgId, customerId]);
      await owner.query("DELETE FROM customers WHERE org_id = $1 AND customer_id = $2", [testUser.orgId, customerId]);
    }
  });

  // Each widget reads these fields (widgets/*.tsx); a result that lost one
  // would show an error box instead of data.
  it("give list_orders and get_sales_summary results with the fields their widgets read", async () => {
    const orders = await call("list_orders", { limit: 5 });
    expect(orders.structuredContent, textOf(orders)).toMatchObject({ orders: expect.any(Array), matching_orders: expect.any(Number) });
    expect(Object.keys((orders.structuredContent as { orders: object[] }).orders[0]!).sort()).toEqual(
      ["city", "customer", "lines", "order_date", "order_number", "total", "units"],
    );
    for (const group_by of ["month", "product", "customer"]) {
      const summary = await call("get_sales_summary", { group_by });
      expect(summary.structuredContent).toMatchObject({ group_by, groups: expect.any(Array), totals: { groups: expect.any(Number), orders: expect.any(Number), units: expect.any(Number), revenue: expect.any(Number) } });
      // The chart labels each group with the column named after group_by.
      for (const group of (summary.structuredContent as { groups: Record<string, unknown>[] }).groups) {
        expect(group[group_by], group_by).toBeDefined();
        expect(group.revenue, group_by).toEqual(expect.any(Number));
      }
    }
  });
});

describe("open_order_form", () => {
  it("lists the company's customers and products with prices, and saves nothing", async () => {
    const before = await owner.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [testUser.orgId]);
    const result = await call("open_order_form", {});
    expect(result.isError, textOf(result)).toBeFalsy();
    const form = formOf(result);
    // The demo data has 12 customers and 12 products, all under the cap.
    expect(form.customers).toHaveLength(12);
    expect(form.products).toHaveLength(12);
    expect(form.truncated).toBe(false);
    expect(form.products.every((p) => p.price > 0)).toBe(true);
    expect(form.prefill).toEqual({ items: [], left_out: 0 });
    const after = await owner.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [testUser.orgId]);
    expect(after.rows[0]!.n).toBe(before.rows[0]!.n);
  });

  it("matches the prefill against the company's own lists, and counts what didn't match without repeating it", async () => {
    // Any case in, exact names out; a product the company doesn't sell is left out.
    const result = await call("open_order_form", {
      customer: "chai corner",
      items: [{ product: "butter 200G", quantity: 2 }, { product: "Rusk 400g" }, { product: "Not A Product" }],
    });
    const { customers, prefill } = formOf(result);
    expect(prefill).toEqual({
      customer_email: customers.find((c) => c.name === "Chai Corner")!.email,
      items: [{ product: "Butter 200g", quantity: 2 }, { product: "Rusk 400g", quantity: 1 }],
      left_out: 1,
    });
    expect(JSON.stringify(result)).not.toContain("Not A Product");
    expect(textOf(result)).toContain("Nothing is saved until the user presses Create order");

    const nobody = formOf((await call("open_order_form", { customer: "Someone Unknown" })));
    expect(nobody.prefill).toEqual({ items: [], left_out: 1 });
  });

  it("joins a product named twice into one line, because the form allows each product once", async () => {
    const { prefill } = formOf(
      await call("open_order_form", { items: [{ product: "Rusk 400g", quantity: 3 }, { product: "rusk 400g", quantity: 4 }] }),
    );
    expect(prefill).toEqual({ items: [{ product: "Rusk 400g", quantity: 7 }], left_out: 0 });
  });

  it(`lists at most ${ORDER_FORM_LIMIT} customers and products, and says when it cut the list`, async () => {
    // Enough extra customers to go over the cap, in this test company only.
    await owner.query(
      `INSERT INTO customers (org_id, name, email, city)
       SELECT $1, 'Extra ' || n, 'extra-' || n || '@example.com', 'Lahore' FROM generate_series(1, $2::int) AS n`,
      [testUser.orgId, ORDER_FORM_LIMIT],
    );
    const form = formOf((await call("open_order_form", {})));
    expect(form.customers).toHaveLength(ORDER_FORM_LIMIT);
    expect(form.truncated).toBe(true);
    await owner.query("DELETE FROM customers WHERE org_id = $1 AND name LIKE 'Extra %'", [testUser.orgId]);
  });

  it("refuses arguments it doesn't know, such as a company or a price", async () => {
    for (const args of [{ org_id: "someone-else" }, { items: [{ product: "Butter 200g", price: 1 }] }]) {
      const result = await call("open_order_form", args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it("gives create_order, called the way the form calls it, a result the form can read", async () => {
    const { customers, products } = formOf((await call("open_order_form", {})));
    // The form sends the customer's email and product names with quantities, never a price.
    const result = await call("create_order", { customer: customers[0]!.email, items: [{ product: products[0]!.name, quantity: 3 }] });
    expect(result.isError, textOf(result)).toBeFalsy();
    const order = result.structuredContent as { customer: string; lines: unknown[] };
    expect(order.customer).toBe(customers[0]!.name);
    expect(order.lines).toEqual([{ product: products[0]!.name, quantity: 3, unit_price: products[0]!.price, line_total: Math.round(products[0]!.price * 300) / 100 }]);
  });
});
