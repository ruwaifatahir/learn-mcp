import pg from "pg";

/**
 * Copies the demo company's sales (loaded by db/migrations/0004) into your
 * own company, so your signed-in account has data to ask about.
 *
 *   npm run seed -- <orgId>                              your dev branch (.dev.vars)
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
    // Any categories or customers mean the company already has data of its own.
    const { rows } = await client.query<{ n: number }>(
      "SELECT (SELECT count(*) FROM categories WHERE org_id = $1)::int + (SELECT count(*) FROM customers WHERE org_id = $1)::int AS n",
      [orgId],
    );
    if (rows[0]!.n > 0) throw new Error(`Company ${orgId} already has sales data; nothing was copied.`);

    // Parents before children, so every foreign key finds its row.
    await client.query("INSERT INTO categories (org_id, category_id, name) SELECT $1, category_id, name FROM categories WHERE org_id = $2", [orgId, DEMO_ORG]);
    await client.query("INSERT INTO customers (org_id, customer_id, name, email, city) SELECT $1, customer_id, name, email, city FROM customers WHERE org_id = $2", [orgId, DEMO_ORG]);
    await client.query("INSERT INTO products (org_id, product_id, category_id, name, price) SELECT $1, product_id, category_id, name, price FROM products WHERE org_id = $2", [orgId, DEMO_ORG]);
    const orders = await client.query("INSERT INTO orders (org_id, order_id, order_number, customer_id, order_date) SELECT $1, order_id, order_number, customer_id, order_date FROM orders WHERE org_id = $2", [orgId, DEMO_ORG]);
    await client.query("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) SELECT $1, order_id, product_id, quantity, unit_price FROM order_items WHERE org_id = $2", [orgId, DEMO_ORG]);
    // The flat sheet too, so compare_designs has both designs to compare.
    await client.query(
      `INSERT INTO staging.flat_sales (org_id, order_number, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
       SELECT $1, order_number, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity
       FROM staging.flat_sales WHERE org_id = $2 ORDER BY row_id`,
      [orgId, DEMO_ORG],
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
    console.error("Usage: npm run seed -- <orgId>   (DATABASE_URL comes from .dev.vars, or set it to another branch)");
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
