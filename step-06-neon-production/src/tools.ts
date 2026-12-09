import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import type { Caller } from "./auth";
import { withDb } from "./db";

// The fixed queries. The sales tools never take SQL from the model: the model
// picks a name, and the name selects one of these files. Each file is plain SQL
// that runs as-is in psql (with $1 replaced by a company ID in quotes); Wrangler
// imports .sql files as text. The only value in any of them is $1, the caller's
// company from the verified token, and every join also matches org_id.
//
// Revenue is always sum(unit_price * quantity): the price on the day of each
// sale, never today's catalog price. Money is cast to float8 so it reaches the
// model as a JSON number (pg returns numeric as a string).
import monthlyRevenue from "./sql/questions/monthly_revenue.sql";
import topProducts from "./sql/questions/top_products.sql";
import topCustomers from "./sql/questions/top_customers.sql";
import revenueByCategory from "./sql/questions/revenue_by_category.sql";
import revenueByCity from "./sql/questions/revenue_by_city.sql";
import averageOrderValue from "./sql/questions/average_order_value.sql";
import recentOrders from "./sql/questions/recent_orders.sql";
import inactiveCustomers from "./sql/questions/inactive_customers.sql";
import priceChanges from "./sql/questions/price_changes.sql";
import slowestProducts from "./sql/questions/slowest_products.sql";

// Each comparison asks the flat sheet (staging.flat_sales) and the normalized
// tables the same question in one query, and returns the answers side by side
// with a finding column saying what differs.
import compareTotalRevenue from "./sql/compare/total_revenue.sql";
import compareRevenueByCategory from "./sql/compare/revenue_by_category.sql";
import compareCustomers from "./sql/compare/customers.sql";
import compareProducts from "./sql/compare/products.sql";

/**
 * Registers the tools. `caller` is the signed-in user, their company and
 * role, checked for this request (src/index.ts). Tools take the company from
 * here, never from their own arguments.
 *
 * Invalid input never reaches the handlers: the SDK checks it against each
 * tool's input schema first and returns our schema messages to the model as
 * an `isError` result.
 */
export function registerTools(server: McpServer, caller: Caller): void {
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "Lists the people in the signed-in user's company: each person's name, email, role (admin or member) and when they joined. " +
        "Only company admins may use it; for anyone else it returns an error saying so. " +
        "Use it when an admin asks who is in their company or team.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(
          z.object({
            name: z.string(),
            email: z.string(),
            role: z.string().describe("admin or member"),
            joinedAt: z.string().describe("When they joined the company, ISO 8601."),
          }),
        ),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      // The role was read from the member table for this request (src/index.ts),
      // so this check is made on every call. Hiding the tool from members
      // wouldn't be enough: anyone who knows its name can still call it.
      if (caller.role !== "admin") {
        const text =
          "Forbidden (403): only company admins can list the company's members, and you are a member. " +
          "Ask an admin of your company if you need this list.";
        return { isError: true, content: [{ type: "text", text }] };
      }
      return guard(
        "list_company_members",
        "The company directory could not be reached just now. Nothing was changed. Try list_company_members again in a moment.",
        async () => {
          // Only the caller's own company, from the verified token: never from input.
          // The members live in the auth database (D1), read through the
          // Worker's env like index.ts does. Business data lives in Neon (src/db.ts).
          const { results: members } = await env.DB.prepare(
            `SELECT u.name, u.email, m.role, m.createdAt AS joinedAt
             FROM member m JOIN "user" u ON u.id = m.userId
             WHERE m.organizationId = ? ORDER BY m.createdAt`,
          )
            .bind(caller.orgId)
            .all<{ name: string; email: string; role: string; joinedAt: string }>();
          const lines = members.map((m) => `- ${m.name} <${m.email}>, ${m.role}, joined ${m.joinedAt}`);
          const text = `${members.length} member(s) in your company:\n${lines.join("\n")}`;
          return { content: [{ type: "text", text }], structuredContent: { members } };
        },
      );
    },
  );

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describes the company's sales database: its five tables (customers, categories, products, orders, order_items), " +
        "their columns, their keys and checks, and how many rows the signed-in user's company has in each. " +
        "It returns no sales figures. Use it when the user asks what data is available, how the tables relate, " +
        "or why the design looks the way it does. For sales figures, use answer_business_question.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        tables: z.array(
          z.object({
            name: z.string(),
            rowsForYourCompany: z.number(),
            columns: z.array(z.string()).describe('Each as "name type", plus "not null" where it applies.'),
            keys: z.array(z.string()).describe("Primary, foreign and unique keys and checks, as Postgres defines them."),
          }),
        ),
        notes: z.string(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () =>
      guard("describe_schema", "The sales database could not be reached just now. Try describe_schema again in a moment.", () =>
        withDb(async (client) => {
          // Read from Postgres's own catalog, so the answer always matches the
          // real tables. The structure is the same for every company.
          const tableNames = ["customers", "categories", "products", "orders", "order_items"];
          const columns = await client.query<{ table_name: string; column: string }>(
            `SELECT c.relname AS table_name,
                    a.attname || ' ' || format_type(a.atttypid, a.atttypmod) || CASE WHEN a.attnotnull THEN ' not null' ELSE '' END AS column
             FROM pg_attribute a
             JOIN pg_class c ON c.oid = a.attrelid
             WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1) AND a.attnum > 0 AND NOT a.attisdropped
             ORDER BY c.relname, a.attnum`,
            [tableNames],
          );
          const keys = await client.query<{ table_name: string; key: string }>(
            `SELECT c.relname AS table_name, pg_get_constraintdef(k.oid) AS key
             FROM pg_constraint k
             JOIN pg_class c ON c.oid = k.conrelid
             WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1) AND k.contype IN ('p', 'f', 'u', 'c')
             ORDER BY c.relname, k.contype DESC, k.conname`,
            [tableNames],
          );
          // The row counts are the only part that depends on the company.
          const counts = await client.query<Record<string, number>>(
            `SELECT (SELECT count(*) FROM customers WHERE org_id = $1)::int AS customers,
                    (SELECT count(*) FROM categories WHERE org_id = $1)::int AS categories,
                    (SELECT count(*) FROM products WHERE org_id = $1)::int AS products,
                    (SELECT count(*) FROM orders WHERE org_id = $1)::int AS orders,
                    (SELECT count(*) FROM order_items WHERE org_id = $1)::int AS order_items`,
            [caller.orgId],
          );

          const tables = tableNames.map((name) => ({
            name,
            rowsForYourCompany: counts.rows[0]?.[name] ?? 0,
            columns: columns.rows.filter((row) => row.table_name === name).map((row) => row.column),
            keys: keys.rows.filter((row) => row.table_name === name).map((row) => row.key),
          }));
          const notes =
            "Every table has org_id, and it is part of every key, so a row can only point at rows of the same company. " +
            "order_items.unit_price is the price on the day of the sale; products.price is today's catalog price. " +
            "Revenue is the sum of unit_price * quantity.";

          const text =
            notes +
            "\n\n" +
            tables
              .map((t) => `${t.name} (${t.rowsForYourCompany} rows for your company)\n  ${t.columns.join(", ")}\n  ${t.keys.join("\n  ")}`)
              .join("\n\n");
          return { content: [{ type: "text", text }], structuredContent: { tables, notes } };
        }),
      ),
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answers one of ten fixed questions about the signed-in user's company's sales, from its own data only. " +
        "Use it whenever the user asks about revenue, best or worst products, top customers, categories, cities, " +
        "recent orders, inactive customers or price changes. Pick the question closest to what they asked; " +
        "if none fits, tell them which questions are available instead of guessing. " +
        "It takes a question name, never SQL. Amounts are in the company's own currency, as recorded on each sale.",
      inputSchema: z.object({
        question: z
          .enum([
            "monthly_revenue",
            "top_products",
            "top_customers",
            "revenue_by_category",
            "revenue_by_city",
            "average_order_value",
            "recent_orders",
            "inactive_customers",
            "price_changes",
            "slowest_products",
          ])
          .describe(
            "Which question to answer:\n" +
              "- monthly_revenue: revenue and number of orders for each month, oldest first.\n" +
              "- top_products: the 10 products that brought in the most revenue, with units sold.\n" +
              "- top_customers: the 10 customers who spent the most, with their city and number of orders.\n" +
              "- revenue_by_category: revenue, units and share of total revenue (percent) for each category.\n" +
              "- revenue_by_city: revenue, customers and orders for each customer city.\n" +
              "- average_order_value: total orders, total revenue, average order value and average lines per order.\n" +
              "- recent_orders: the 10 most recent orders, with date, customer, lines and total.\n" +
              "- inactive_customers: customers with no order in the last 90 days (as of today), with their last order date or 'never'. " +
              "No rows means every customer has ordered in the last 90 days.\n" +
              "- price_changes: products sold at a price other than today's catalog price, with the lowest and highest price charged.\n" +
              "- slowest_products: the 5 products with the fewest units sold, including any never sold.",
          ),
      }),
      outputSchema: z.object({
        question: z.string(),
        rows: z.array(z.record(z.string(), z.union([z.string(), z.number()]))),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ question }) =>
      guard(
        "answer_business_question",
        `The sales database could not be reached just now. Try answer_business_question with "${question}" again in a moment.`,
        () =>
          withDb(async (client) => {
            // Each name the model can pick, and the query it runs.
            const QUESTIONS = {
              monthly_revenue: monthlyRevenue,
              top_products: topProducts,
              top_customers: topCustomers,
              revenue_by_category: revenueByCategory,
              revenue_by_city: revenueByCity,
              average_order_value: averageOrderValue,
              recent_orders: recentOrders,
              inactive_customers: inactiveCustomers,
              price_changes: priceChanges,
              slowest_products: slowestProducts,
            };
            const { rows } = await client.query<Record<string, string | number>>(QUESTIONS[question], [caller.orgId]);
            const lines = rows.map((row) => "- " + Object.entries(row).map(([key, value]) => `${key}: ${value}`).join(", "));
            // No rows is a real answer, not a failure: say so, so the model
            // doesn't tell the user the report is broken.
            const text = rows.length
              ? `${question}:\n${lines.join("\n")}`
              : `${question}: no rows. Nothing in your company's data matches this question, and that is the answer, not an error ` +
                `(for inactive_customers: every customer ordered in the last 90 days; for price_changes: every sale was at today's price). ` +
                `If your company has no sales data at all, describe_schema shows 0 rows in every table.`;
            return { content: [{ type: "text", text }], structuredContent: { question, rows } };
          }),
      ),
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat sheet with the normalized design",
      description:
        "Asks one question of both designs of the company's sales data: the original flat spreadsheet " +
        "(staging.flat_sales, one row per order line with the customer and product repeated on every row) and the " +
        "normalized tables (customers, categories, products, orders, order_items). Returns the two answers side by side, " +
        "with flat_ and normalized_ columns and a finding column naming each difference and anomaly. " +
        "Use it when the user asks why the data was normalized, what was wrong with the spreadsheet, or whether the two " +
        "designs agree. For ordinary sales questions use answer_business_question.",
      inputSchema: z.object({
        question: z
          .enum(["total_revenue", "revenue_by_category", "customers", "products"])
          .describe(
            "Which question to ask both designs:\n" +
              "- total_revenue: total revenue and row counts from each design, and how far the flat total is short.\n" +
              "- revenue_by_category: revenue per category from each design.\n" +
              "- customers: how often the flat sheet repeats each customer's details, and whether the copies agree.\n" +
              "- products: each product in both designs, and the prices the flat sheet can't tell apart.",
          ),
      }),
      outputSchema: z.object({
        question: z.string(),
        rows: z.array(z.record(z.string(), z.union([z.string(), z.number()]))),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ question }) =>
      guard(
        "compare_designs",
        `The sales database could not be reached just now. Try compare_designs with "${question}" again in a moment.`,
        () =>
          withDb(async (client) => {
            // Without data in both designs there is nothing to compare, and
            // empty results would look like the designs agree.
            const { rows: found } = await client.query<{ flat: boolean; normalized: boolean }>(
              `SELECT EXISTS (SELECT 1 FROM staging.flat_sales WHERE org_id = $1) AS flat,
                      EXISTS (SELECT 1 FROM order_items WHERE org_id = $1) AS normalized`,
              [caller.orgId],
            );
            if (!found[0]?.flat || !found[0]?.normalized) {
              const text =
                "There is nothing to compare: your company needs sales data in both the flat sheet and the normalized tables. " +
                "Loading the demo data (npm run seed) fills both.";
              return { isError: true, content: [{ type: "text", text }] };
            }
            // Each name the model can pick, and the query it runs.
            const COMPARISONS = {
              total_revenue: compareTotalRevenue,
              revenue_by_category: compareRevenueByCategory,
              customers: compareCustomers,
              products: compareProducts,
            };
            const { rows } = await client.query<Record<string, string | number>>(COMPARISONS[question], [caller.orgId]);
            const lines = rows.map((row) => "- " + Object.entries(row).map(([key, value]) => `${key}: ${value}`).join(", "));
            const text = `${question}, flat sheet against normalized tables:\n${lines.join("\n")}`;
            return { content: [{ type: "text", text }], structuredContent: { question, rows } };
          }),
      ),
  );
}

/**
 * Runs a tool's database work and turns an unexpected failure (a database
 * that is down, a dropped connection, a timeout) into a recoverable error, so
 * a tool never throws to the client. The model gets text saying what to do
 * next (book lesson 17.3); the real error is only logged, because it may hold
 * internal details and the model can't fix it.
 */
async function guard(tool: string, onFailure: string, work: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await work();
  } catch (error) {
    // Only the error, never the rows: they are the customer's data.
    console.error(JSON.stringify({ event: "tool_failed", tool, error: String(error) }));
    return { isError: true, content: [{ type: "text", text: onFailure }] };
  }
}
