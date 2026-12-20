import pg from "pg";

/**
 * Copies the demo company's sales (loaded by db/migrations/0004) into your
 * own company, so your signed-in account has data to ask about.
 *
 *   npm run seed -- <orgId>                              your dev branch (.env)
 *   DATABASE_URL=<branch url> npm run seed -- <orgId>    any other branch
 *
 * <orgId> is your company's ID in the auth database (D1). NOTES.md shows the
 * query that finds it.
 *
 * Rows keep their IDs: the company is part of every key, so customer 3 of
 * "demo" and customer 3 of your company are different rows. It copies into a
 * company with no sales yet, and refuses otherwise, so it never mixes with
 * or overwrites real data and running it twice changes nothing.
 */

export const DEMO_ORG = "demo";

/** Copies the demo data into `orgId` in one transaction. Returns the order count. */
export async function copyDemoData(client: pg.Client, orgId: string): Promise<number> {
  // Better Auth IDs are letters and digits; anything else is a typo.
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(orgId) || orgId === DEMO_ORG) {
    throw new Error(`"${orgId}" is not a company ID. Pass your organization's ID from the auth database.`);
  }
  await client.query("BEGIN");
  try {
    // Row-level security is forced on these tables, for their owner too
    // (db/migrations/0007), so this script sets the company the way forTenant
    // does, for this transaction only: first the demo company, to read its
    // rows, then yours, to write them. A role with BYPASSRLS (a superuser, or
    // Neon's neondb_owner) skips the policies, so every query also keeps its
    // own org_id filter.
    const setCompany = (org: string) => client.query("SELECT set_config('app.tenant_id', $1, true)", [org]);

    // 1. Read the demo company's rows: each table as one JSON array, as text.
    await setCompany(DEMO_ORG);
    const { rows: read } = await client.query<Record<string, string | null>>(
      `SELECT (SELECT json_agg(t)::text FROM categories t WHERE org_id = $1) AS categories,
              (SELECT json_agg(t)::text FROM customers t WHERE org_id = $1) AS customers,
              (SELECT json_agg(t)::text FROM products t WHERE org_id = $1) AS products,
              (SELECT json_agg(t)::text FROM orders t WHERE org_id = $1) AS orders,
              (SELECT json_agg(t)::text FROM order_items t WHERE org_id = $1) AS order_items,
              (SELECT json_agg(t ORDER BY row_id)::text FROM staging.flat_sales t WHERE org_id = $1) AS flat_sales`,
      [DEMO_ORG],
    );
    const demo = read[0]!;
    if (!demo.orders) throw new Error("There is no demo data to copy. Has `npm run migrate` run on this branch?");

    // 2. Write them as your company.
    await setCompany(orgId);
    // Any categories or customers mean the company already has data of its own.
    const { rows } = await client.query<{ n: number }>(
      "SELECT (SELECT count(*) FROM categories WHERE org_id = $1)::int + (SELECT count(*) FROM customers WHERE org_id = $1)::int AS n",
      [orgId],
    );
    if (rows[0]!.n > 0) throw new Error(`Company ${orgId} already has sales data; nothing was copied.`);

    // Parents before children, so every foreign key finds its row.
    // json_populate_recordset turns a JSON array back into rows of the table.
    await client.query(
      "INSERT INTO categories (org_id, category_id, name) SELECT $1, category_id, name FROM json_populate_recordset(null::categories, $2::json)",
      [orgId, demo.categories],
    );
    await client.query(
      "INSERT INTO customers (org_id, customer_id, name, email, city) SELECT $1, customer_id, name, email, city FROM json_populate_recordset(null::customers, $2::json)",
      [orgId, demo.customers],
    );
    await client.query(
      // The description too (step 8), but not its embedding: npm run embed makes that.
      "INSERT INTO products (org_id, product_id, category_id, name, price, description) SELECT $1, product_id, category_id, name, price, description FROM json_populate_recordset(null::products, $2::json)",
      [orgId, demo.products],
    );
    const orders = await client.query(
      "INSERT INTO orders (org_id, order_id, order_number, customer_id, order_date) SELECT $1, order_id, order_number, customer_id, order_date FROM json_populate_recordset(null::orders, $2::json)",
      [orgId, demo.orders],
    );
    await client.query(
      "INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) SELECT $1, order_id, product_id, quantity, unit_price FROM json_populate_recordset(null::order_items, $2::json)",
      [orgId, demo.order_items],
    );
    // The flat sheet too, so compare_designs has both designs to compare.
    await client.query(
      `INSERT INTO staging.flat_sales (org_id, order_number, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
       SELECT $1, order_number, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity
       FROM json_populate_recordset(null::staging.flat_sales, $2::json) ORDER BY row_id`,
      [orgId, demo.flat_sales],
    );
    await client.query("COMMIT");
    return orders.rowCount ?? 0;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

// ---- run from the command line ---------------------------------------------------
// Only when started as `node scripts/seed.ts`, not when a test imports it.
if (process.argv[1]?.replace(/\\/g, "/").endsWith("scripts/seed.ts")) {
  const url = process.env.DATABASE_URL;
  const orgId = process.argv[2];
  if (!url?.startsWith("postgres") || !orgId) {
    console.error("Usage: npm run seed -- <orgId>   (DATABASE_URL comes from .env, or set it to another branch)");
    process.exit(1);
  }
  const client = new pg.Client({ connectionString: url });
  // A dropped connection is reported, not an unhandled crash (see src/db.ts).
  client.on("error", (error) => console.error(`Connection error: ${error.message}`));
  try {
    await client.connect();
    const { rows } = await client.query<{ db: string }>("SELECT current_database() AS db");
    const orders = await copyDemoData(client, orgId);
    console.log(`Copied the demo company's ${orders} orders into company ${orgId}, on database "${rows[0]?.db}".`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}
