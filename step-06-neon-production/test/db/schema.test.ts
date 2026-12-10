import { env } from "cloudflare:workers";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { copyDemoData } from "../../scripts/seed.ts";

// Checks the normalised tables (db/migrations/0002 to 0004) in this run's
// real Postgres, where global-setup applied every migration.
let client: pg.Client;

beforeEach(async () => {
  client = new pg.Client({ connectionString: env.TEST_OWNER_DATABASE_URL });
  client.on("error", () => {}); // see src/db.ts
  await client.connect();
});

afterEach(async () => {
  await client.end();
});

async function count(table: string, orgId: string): Promise<number> {
  // `table` is always one of the fixed names below, never input.
  const { rows } = await client.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [orgId]);
  return rows[0]!.n;
}

/** Runs `work` inside a transaction that is always rolled back. */
async function thenUndo(work: () => Promise<void>): Promise<void> {
  await client.query("BEGIN");
  try {
    await work();
  } finally {
    await client.query("ROLLBACK");
  }
}

describe("the normalised sales tables", () => {
  it("hold every line of the flat sheet for the demo company, each fact once", async () => {
    expect(await count("categories", "demo")).toBe(4);
    expect(await count("customers", "demo")).toBe(12);
    expect(await count("products", "demo")).toBe(12);
    expect(await count("orders", "demo")).toBe(421);
    // 1,045 sheet rows, six of which held two products.
    expect(await count("order_items", "demo")).toBe(1051);
    // And the money matches the sheet, cell by cell.
    const { rows } = await client.query<{ flat: string; normalised: string }>(`
      SELECT
        (SELECT sum(price::numeric * qty::int) FROM staging.flat_sales f,
           unnest(string_to_array(f.unit_price, ', '), string_to_array(f.quantity, ', ')) AS c(price, qty)
         WHERE f.org_id = 'demo') AS flat,
        (SELECT sum(unit_price * quantity) FROM order_items WHERE org_id = 'demo') AS normalised`);
    expect(rows[0]!.normalised).toBe(rows[0]!.flat);
  });

  it("keeps the price each order was sold at, not today's catalog price", async () => {
    const { rows } = await client.query<{ unit_price: string; price: string }>(`
      SELECT DISTINCT i.unit_price, p.price
      FROM order_items i JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
      WHERE p.org_id = 'demo' AND p.name = 'Ground Coffee 500g'
      ORDER BY i.unit_price`);
    expect(rows).toEqual([
      { unit_price: "2400.00", price: "2650.00" },
      { unit_price: "2650.00", price: "2650.00" },
    ]);
  });

  it("never lets a row point at another company's row", async () => {
    // Customer 1 exists for "demo", not for "other". The key is (org_id, customer_id).
    await expect(
      client.query("INSERT INTO orders (org_id, order_number, customer_id, order_date) VALUES ('other', 'SO-1', 1, '2026-12-01')"),
    ).rejects.toThrow(/violates foreign key constraint/);
  });

  it("refuses values the business would never have", async () => {
    await thenUndo(async () => {
      await expect(client.query("UPDATE order_items SET quantity = 0 WHERE org_id = 'demo'")).rejects.toThrow(/check constraint/);
    });
    await thenUndo(async () => {
      await expect(
        client.query("INSERT INTO customers (org_id, name, email, city) VALUES ('demo', 'Copy', 'orders@chaicorner.example', 'Lahore')"),
      ).rejects.toThrow(/duplicate key/);
    });
  });

  it("has none of the flat sheet's anomalies", async () => {
    await thenUndo(async () => {
      // Update: a new email is one row.
      const update = await client.query("UPDATE customers SET email = 'accounts@chaicorner.example' WHERE org_id = 'demo' AND name = 'Chai Corner'");
      expect(update.rowCount).toBe(1);
      // Insert: a product nobody has ordered yet.
      await client.query(
        "INSERT INTO products (org_id, category_id, name, price) SELECT 'demo', category_id, 'Oat Milk 1L', 550.00 FROM categories WHERE org_id = 'demo' AND name = 'Dairy'",
      );
      // Delete: cancelling the only order keeps the customer and the product.
      await client.query("DELETE FROM orders WHERE org_id = 'demo' AND order_number = 'SO-1421'");
      const { rows } = await client.query<{ customers: number; products: number }>(`
        SELECT (SELECT count(*)::int FROM customers WHERE org_id = 'demo' AND name = 'Rawal Bakers') AS customers,
               (SELECT count(*)::int FROM products WHERE org_id = 'demo' AND name = 'Fruit Cake 1kg') AS products`);
      expect(rows[0]).toEqual({ customers: 1, products: 1 });
    });
  });
});

describe("the seed script", () => {
  it("copies the demo data into a new company once, and refuses a second time", async () => {
    const orgId = `test_${crypto.randomUUID().slice(0, 8)}`;
    expect(await copyDemoData(client, orgId)).toBe(421);
    for (const table of ["categories", "customers", "products", "orders", "order_items", "staging.flat_sales"]) {
      expect(await count(table, orgId)).toBe(await count(table, "demo"));
    }
    await expect(copyDemoData(client, orgId)).rejects.toThrow("already has sales data");
    await expect(copyDemoData(client, "demo")).rejects.toThrow("is not a company ID");
  });

  it("works for an owner that can't skip row-level security, because it sets the company itself", async () => {
    // The local test owner is a superuser, which skips every policy, and so
    // does Neon's neondb_owner. So the script runs here as a role with only
    // the rights it needs and no BYPASSRLS: forced row-level security applies
    // to it, and without set_config it would read and write nothing.
    await client.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'test_seed_no_bypass') THEN CREATE ROLE test_seed_no_bypass NOBYPASSRLS; END IF;
    END $$`);
    await client.query("GRANT USAGE ON SCHEMA staging TO test_seed_no_bypass");
    await client.query("GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA public, staging TO test_seed_no_bypass");
    const orgId = `test_${crypto.randomUUID().slice(0, 8)}`;
    await client.query("SET ROLE test_seed_no_bypass");
    try {
      expect(await copyDemoData(client, orgId)).toBe(421);
    } finally {
      await client.query("RESET ROLE");
    }
    for (const table of ["categories", "customers", "products", "orders", "order_items", "staging.flat_sales"]) {
      expect(await count(table, orgId)).toBe(await count(table, "demo"));
    }
  });
});
