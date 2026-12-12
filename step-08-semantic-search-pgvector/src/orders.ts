import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "./tenant";
import { forTenant } from "./db";
import { guard } from "./guard";

import listOrdersSql from "./sql/orders/list_orders.sql";
import summaryByMonth from "./sql/summary/by_month.sql";
import summaryByProduct from "./sql/summary/by_product.sql";
import summaryByCustomer from "./sql/summary/by_customer.sql";

/**
 * The tools for paging through orders and summing them up. Like every tool,
 * they take the company from `tenant` (the verified token), never from their
 * arguments, and run their queries through forTenant.
 *
 * Both keep their answers small enough for the model's context: list_orders
 * returns one page at a time, and get_sales_summary returns a limited number
 * of groups plus the true totals over all of them.
 */
export function registerOrderTools(server: McpServer, tenant: TenantContext): void {
  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "Lists the signed-in user's company's orders, newest first, one page at a time: each order's number, date, " +
        "customer, city, number of lines, units and total. Optional filters narrow it to a date range, customers whose " +
        "name contains some text, or orders containing a product whose name contains some text. " +
        "If more orders match than fit on one page, the result has a next_cursor: to get the next page, call list_orders " +
        "again with exactly the same filters and that cursor. Use it when the user wants to see, find or check orders. " +
        "For totals by month, product or customer use get_sales_summary instead of adding up pages.",
      inputSchema: z.object({
        date_from: z.iso.date().optional().describe("First order date to include, YYYY-MM-DD."),
        date_to: z.iso.date().optional().describe("Last order date to include, YYYY-MM-DD."),
        customer: z.string().trim().min(1).max(100).optional().describe("Only customers whose name contains this text (any case)."),
        product: z.string().trim().min(1).max(100).optional().describe("Only orders with a product whose name contains this text (any case)."),
        limit: z.number().int().min(1).max(50).default(20).describe("Orders per page, 1 to 50. Default 20."),
        cursor: z.string().max(200).optional().describe("next_cursor from the previous page. Leave out for the first page."),
      }),
      outputSchema: z.object({
        orders: z.array(
          z.object({
            order_number: z.string(),
            order_date: z.string(),
            customer: z.string(),
            city: z.string(),
            lines: z.number(),
            units: z.number(),
            total: z.number(),
          }),
        ),
        matching_orders: z.number().describe("How many orders match the filters, across all pages."),
        next_cursor: z.string().optional().describe("Pass it back as cursor for the next page. Missing on the last page."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ date_from, date_to, customer, product, limit, cursor }) => {
      if (date_from && date_to && date_from > date_to) {
        const text = `date_from (${date_from}) is after date_to (${date_to}). Swap them, or leave one out.`;
        return { isError: true, content: [{ type: "text", text }] };
      }

      // The cursor is the date and ID of the last order on the previous page,
      // as base64url JSON. It holds no company: the company always comes from
      // the token, so a cursor made for another company finds nothing here.
      let after: { d: string; id: number } | null = null;
      if (cursor !== undefined) {
        try {
          const json = JSON.parse(atob(cursor.replace(/-/g, "+").replace(/_/g, "/")));
          after = z.object({ d: z.iso.date(), id: z.number().int().positive() }).parse(json);
        } catch {
          const text = "That cursor isn't one list_orders gave out. Call list_orders without a cursor to start from the first page.";
          return { isError: true, content: [{ type: "text", text }] };
        }
      }

      // "chai" becomes "%chai%" for ILIKE, with ILIKE's own wildcards (% and _)
      // and its escape character escaped, so they match as plain text.
      const customerPattern = customer === undefined ? null : `%${customer.replace(/[\\%_]/g, "\\$&")}%`;
      const productPattern = product === undefined ? null : `%${product.replace(/[\\%_]/g, "\\$&")}%`;

      return guard(tenant, "list_orders", "The orders could not be read just now. Nothing was changed. Try list_orders again in a moment.", () =>
        forTenant(tenant, async (client) => {
          // One more than a page: if it comes back, another page follows.
          const { rows } = await client.query<{
            order_id: number; order_number: string; order_date: string; customer: string; city: string;
            lines: number; units: number; total: number; matching_orders: number;
          }>(listOrdersSql, [
            tenant.orgId, date_from ?? null, date_to ?? null, customerPattern, productPattern,
            after?.d ?? null, after?.id ?? null, limit + 1,
          ]);
          const page = rows.slice(0, limit);
          const last = page.at(-1);
          const next_cursor =
            rows.length > limit && last
              ? btoa(JSON.stringify({ d: last.order_date, id: last.order_id })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
              : undefined;
          // Every row carries the count; with no rows, nothing matched from here on.
          const matching_orders = rows[0]?.matching_orders ?? 0;
          // order_id only goes into the cursor, so it isn't shown.
          const orders = page.map(({ order_id: _id, matching_orders: _count, ...order }) => order);

          const lines = orders.map((o) => `- ${o.order_number}, ${o.order_date}, ${o.customer} (${o.city}): ${o.lines} lines, ${o.units} units, total ${o.total}`);
          const text = orders.length
            ? `${orders.length} of ${matching_orders} matching orders, newest first:\n${lines.join("\n")}\n` +
              (next_cursor
                ? `More orders follow: call list_orders again with the same filters and cursor "${next_cursor}".`
                : "That is the last page.")
            : matching_orders
              ? "No more orders: the previous page was the last."
              : "No orders match these filters. That is the answer, not an error; try wider filters if the user expected some.";
          // next_cursor is left out on the last page, not null: a "null" type in a schema is less portable.
          return { content: [{ type: "text", text }], structuredContent: { orders, matching_orders, ...(next_cursor ? { next_cursor } : {}) } };
        }),
      );
    },
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Totals the signed-in user's company's sales by month, by product or by customer: orders, units and revenue for " +
        "each group, plus the totals over all groups. Optionally only for a date range. " +
        "Months come oldest first (the most recent ones if limited); products and customers come biggest revenue first. " +
        "The totals always cover every group, even when only the top groups are listed. Use it for questions like " +
        "\"sales per month this year\", \"best-selling products in March\" or \"who were our biggest customers\". " +
        "Amounts are in the company's own currency, at the price on the day of each sale.",
      inputSchema: z.object({
        group_by: z.enum(["month", "product", "customer"]).describe("What to total by."),
        date_from: z.iso.date().optional().describe("First order date to count, YYYY-MM-DD."),
        date_to: z.iso.date().optional().describe("Last order date to count, YYYY-MM-DD."),
        limit: z.number().int().min(1).max(50).default(12).describe("How many groups to list, 1 to 50. Default 12."),
      }),
      outputSchema: z.object({
        group_by: z.string(),
        groups: z.array(z.record(z.string(), z.union([z.string(), z.number()]))),
        totals: z.object({
          groups: z.number().describe("How many groups there are in all; more than listed when the list was limited."),
          orders: z.number(),
          units: z.number(),
          revenue: z.number(),
        }),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ group_by, date_from, date_to, limit }) => {
      if (date_from && date_to && date_from > date_to) {
        const text = `date_from (${date_from}) is after date_to (${date_to}). Swap them, or leave one out.`;
        return { isError: true, content: [{ type: "text", text }] };
      }
      return guard(tenant, "get_sales_summary", "Sales could not be totalled just now. Try get_sales_summary again in a moment.", () =>
        forTenant(tenant, async (client) => {
          const QUERIES = { month: summaryByMonth, product: summaryByProduct, customer: summaryByCustomer };
          const { rows } = await client.query<Record<string, string | number>>(QUERIES[group_by], [
            tenant.orgId, date_from ?? null, date_to ?? null, limit,
          ]);
          // Each row is one group plus the totals over all groups (the same on every row).
          const groups = rows.map(({ total_groups: _g, total_orders: _o, total_units: _u, total_revenue: _r, ...group }) => group);
          const first = rows[0];
          const totals = {
            groups: Number(first?.total_groups ?? 0),
            orders: Number(first?.total_orders ?? 0),
            units: Number(first?.total_units ?? 0),
            revenue: Number(first?.total_revenue ?? 0),
          };

          const plural = group_by === "month" ? "months" : group_by === "product" ? "products" : "customers";
          const range = date_from || date_to ? ` from ${date_from ?? "the start"} to ${date_to ?? "today"}` : "";
          const shown = groups.length < totals.groups ? ` (the ${group_by === "month" ? "latest" : "top"} ${groups.length} of ${totals.groups} ${plural})` : "";
          const lines = groups.map((g) => "- " + Object.entries(g).map(([key, value]) => `${key}: ${value}`).join(", "));
          const text = groups.length
            ? `Sales by ${group_by}${range}${shown}:\n${lines.join("\n")}\n` +
              `Totals over all ${totals.groups} ${plural}: ${totals.orders} orders, ${totals.units} units, revenue ${totals.revenue}.`
            : `No sales${range}. That is the answer, not an error.`;
          return { content: [{ type: "text", text }], structuredContent: { group_by, groups, totals } };
        }),
      );
    },
  );

  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Records a new sales order for the signed-in user's company: one customer and 1 to 50 product lines. " +
        "Each line is charged at the product's current catalog price, which is copied onto the order. " +
        "The order and all its lines are saved together, or nothing is saved. " +
        "Name the customer by their exact name or email, and each product by its exact name, as list_orders, " +
        "get_sales_summary or answer_business_question show them (any case). The order number (SO-...) is chosen for you. " +
        "Confirm the customer, products and quantities with the user before calling it: each call creates a new order.",
      // strictObject: an argument this tool doesn't know (an orgId, a price, an
      // order number) is refused, not quietly ignored.
      inputSchema: z.strictObject({
        customer: z.string().trim().min(1).max(200).describe("The customer's exact name or email."),
        order_date: z.iso
          .date()
          .optional()
          .describe("The order date, YYYY-MM-DD, not in the future. Leave out for today (UTC)."),
        items: z
          .array(
            z.strictObject({
              product: z.string().trim().min(1).max(200).describe("The product's exact name."),
              quantity: z.number().int().min(1).max(10_000).describe("Units, 1 to 10,000."),
            }),
          )
          .min(1)
          .max(50)
          .describe("The order lines, each product once."),
      }),
      outputSchema: z.object({
        order_number: z.string(),
        order_date: z.string(),
        customer: z.string(),
        lines: z.array(z.object({ product: z.string(), quantity: z.number(), unit_price: z.number(), line_total: z.number() })),
        total: z.number(),
      }),
      // It adds an order and changes nothing that exists, so it isn't
      // destructive, but calling it twice makes two orders: not idempotent.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customer, order_date, items }) => {
      // Checks that need no database come first.
      const today = new Date().toISOString().slice(0, 10);
      const date = order_date ?? today;
      if (date > today) {
        const text = `order_date ${date} is in the future (today is ${today}, UTC). Use today's date or an earlier one.`;
        return { isError: true, content: [{ type: "text", text }] };
      }
      const names = items.map((item) => item.product.toLowerCase());
      const repeated = [...new Set(names.filter((name, i) => names.indexOf(name) !== i))];
      if (repeated.length) {
        const text = `Each product may appear once per order, but these appear more than once: ${repeated.join(", ")}. Add their quantities into one line each.`;
        return { isError: true, content: [{ type: "text", text }] };
      }

      return guard(tenant, "create_order", "The order could not be saved just now, and nothing was saved. Try create_order again in a moment.", () =>
        // A write transaction: the order and all its lines are saved together
        // at COMMIT, or, if anything fails, forTenant rolls everything back.
        // The result type is stated: with several different returns, older
        // TypeScript (like the editor's) would widen type: "text" to string.
        forTenant<CallToolResult>(
          tenant,
          async (client) => {
            // One order number at a time per company: two orders created at
            // once would otherwise both pick the same next number. The lock is
            // released at the end of this transaction.
            await client.query("SELECT pg_advisory_xact_lock(hashtext('order_number:' || $1))", [tenant.orgId]);

            // The customer, by exact name or email, in this company only. A
            // customer of another company is "not found", exactly like one
            // that doesn't exist, so the reply gives nothing away.
            const { rows: customers } = await client.query<{ customer_id: number; name: string; email: string }>(
              `SELECT customer_id, name, email FROM customers
               WHERE org_id = $1 AND (lower(email) = lower($2) OR lower(name) = lower($2))`,
              [tenant.orgId, customer],
            );
            if (customers.length === 0) {
              const text = `No customer named "${customer}" in your company. Check the spelling, or use the customer's email.`;
              return { isError: true, content: [{ type: "text", text }] };
            }
            if (customers.length > 1) {
              const text = `More than one customer matches "${customer}": ${customers.map((c) => c.email).join(", ")}. Call again with the right email.`;
              return { isError: true, content: [{ type: "text", text }] };
            }
            const buyer = customers[0]!;

            // The products, by exact name, in this company only.
            const { rows: products } = await client.query<{ product_id: number; name: string }>(
              "SELECT product_id, name FROM products WHERE org_id = $1 AND lower(name) = ANY($2::text[])",
              [tenant.orgId, names],
            );
            const found = new Set(products.map((p) => p.name.toLowerCase()));
            const missing = items.filter((item) => !found.has(item.product.toLowerCase())).map((item) => `"${item.product}"`);
            if (missing.length) {
              const text = `No product named ${missing.join(", ")} in your company. Check the spelling; answer_business_question with top_products or slowest_products lists product names.`;
              return { isError: true, content: [{ type: "text", text }] };
            }

            // Nothing has been written yet. Now the next order number:
            // one more than the company's highest SO- number.
            const { rows: numbers } = await client.query<{ next: number }>(
              `SELECT coalesce(max(substring(order_number FROM '^SO-([0-9]+)$')::int), 1000) + 1 AS next
               FROM orders WHERE org_id = $1`,
              [tenant.orgId],
            );
            const orderNumber = `SO-${numbers[0]!.next}`;

            const { rows: orders } = await client.query<{ order_id: number }>(
              `INSERT INTO orders (org_id, order_number, customer_id, order_date)
               VALUES ($1, $2, $3, $4) RETURNING order_id`,
              [tenant.orgId, orderNumber, buyer.customer_id, date],
            );
            const orderId = orders[0]!.order_id;

            // All lines in one statement. unit_price is copied from the
            // product's price right now, inside this transaction: the price on
            // the day of the sale, which later catalog changes never touch
            // (the design from step 5). The model never sends a price.
            const productIds = items.map((item) => products.find((p) => p.name.toLowerCase() === item.product.toLowerCase())!.product_id);
            const { rows: lines } = await client.query<{ product: string; quantity: number; unit_price: number; line_total: number }>(
              `WITH inserted AS (
                 INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
                 SELECT $1, $2, p.product_id, x.quantity, p.price
                 FROM unnest($3::int[], $4::int[]) AS x(product_id, quantity)
                 JOIN products p ON p.org_id = $1 AND p.product_id = x.product_id
                 RETURNING product_id, quantity, unit_price
               )
               SELECT p.name AS product, i.quantity,
                      i.unit_price::float8 AS unit_price,
                      round(i.unit_price * i.quantity, 2)::float8 AS line_total
               FROM inserted i
               JOIN products p ON p.org_id = $1 AND p.product_id = i.product_id
               ORDER BY p.name`,
              [tenant.orgId, orderId, productIds, items.map((item) => item.quantity)],
            );
            const total = Math.round(lines.reduce((sum, line) => sum + line.line_total * 100, 0)) / 100;

            const text =
              `Created order ${orderNumber} for ${buyer.name}, dated ${date}:\n` +
              lines.map((l) => `- ${l.product}: ${l.quantity} x ${l.unit_price} = ${l.line_total}`).join("\n") +
              `\nTotal ${total}.`;
            return {
              content: [{ type: "text", text }],
              structuredContent: { order_number: orderNumber, order_date: date, customer: buyer.name, lines, total },
            };
          },
          { readOnly: false },
        ),
      );
    },
  );
}
