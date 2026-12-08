Live MCP URL: https://learn-mcp-step-05.hausofagents.workers.dev/mcp

Done when: Stockroom's customers can ask claude and chatgpt questions about thier sales data and response gets trusted organized data. 

By the end I want to understand: Primary keys, Foreign keys, composiet primary keys, JOIN, schemas, schema migrations, neon branching, 1nf, 2nf, 3nf, why numbered migration, pg driver

Practice: 1 C, 2 A, 3 B, 4 B, 5 A, 6 C, 7 B, 8 D, 9 A, 10 C (9/10; missed 3, the answer is D)

## Normalizing the flat sales sheet, one form at a time

The starting point is `staging.flat_sales` (`db/migrations/0001_flat_sales.sql`): Stockroom's demo company kept its sales in one spreadsheet, with one row per order line, 1,045 rows in all. Every row repeats the customer's name, email and city and the product's name, category and price, and six rows hold two products in one cell. `db/anomalies.sql` shows the three problems this causes:

- **Update anomaly:** Chai Corner's email sits on 120 rows. Changing this year's orders missed 8, so one customer had two emails.
- **Insert anomaly:** a product nobody has ordered can't be added, because every row needs an order.
- **Delete anomaly:** cancelling SO-1421 erased Rawal Bakers and Fruit Cake entirely.

Each normal form is one migration that creates new tables and moves the data into them. The intermediate tables stay in the `staging` schema as the record of how we got here. The final tables are in `public`.

### 1NF: one value per cell, and a real key (`0002_first_normal_form.sql`)

- **Rule:** every cell holds one value, and each row is identified by its own data, not by where it sits.
- **What breaks it:** `product_name`, `category`, `unit_price` and `quantity` hold lists in 6 rows (`"Basmati Rice 5kg, Cheddar Cheese 200g"`, `"3, 2"`). `row_id` is only a sheet row number.
- **Fix:** `staging.sales_1nf` gives each product on each order its own row, with real types (`numeric(10,2)`, `integer`). Its primary key is the data itself, `(org_id, order_number, product_name)`. The 1,045 rows become 1,051.

### 2NF: every column depends on the whole key (`0003_second_normal_form.sql`)

- **Rule:** 1NF, and no non-key column depends on only part of the key.
- **What breaks it:** with the key `(org_id, order_number, product_name)`:
  - `order_date`, `customer_name`, `customer_email` and `customer_city` depend on the order alone.
  - `category` depends on the product alone.
  - `unit_price` and `quantity` depend on the whole key, this product on this order, so they stay.
- **Fix:** split by what each fact is about:
  - `staging.orders_2nf` has the key `(org_id, order_number)`.
  - `staging.products_2nf` has the key `(org_id, product_name)`, plus `list_price`, the latest price the product sold at.
  - `staging.order_items_2nf` joins the two, with foreign keys to both.

  If two lines of one order had disagreed (say two dates), the primary key would have refused the load and the migration would have rolled back. Nothing gets silently picked.

### 3NF: no column depends on another non-key column (`0004_third_normal_form.sql`)

- **Rule:** 2NF, and no transitive dependency (key → non-key column → another column).
- **What breaks it:**
  - **Orders:** in `orders_2nf`, the order determines the customer, and the customer determines `customer_email` and `customer_city` (order → customer → email). So the email still repeats on every one of a customer's orders, and a customer can't exist before their first order.
  - **Products:** in `products_2nf`, `category` is a name copied onto each product. Strictly, a single name column passes 3NF. But renaming "Pantry" would still mean changing every copy, and a category couldn't exist without a product. So it gets its own table too.
- **Fix:** the final tables, `customers`, `categories`, `products`, `orders` and `order_items`. Orders point at customers, and products point at categories.

### Why `unit_price` is on `order_items` as well as `products.price`

They are two different facts:
- `products.price` is the catalog price today.
- `order_items.unit_price` is the price on the day of that sale.

Ground Coffee went from 2400.00 to 2650.00 on 1 June. The orders before June must still say 2400.00, or last year's revenue would change every time the catalog does. So it's a deliberate copy, taken at the moment of sale, and it isn't a 3NF violation: it depends on the order line, not on the product. For the same reason there's no check that the two are equal.

### The company in every key (book lesson 19.7)

Every row has `org_id`, the company's organization ID from step 4's Better Auth. It's part of every key:

- **Primary keys:** `(org_id, order_id)`, `(org_id, customer_id)` and so on.
- **Foreign keys:** they include it too, for example `FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)`. So an order can only name a customer of the **same** company. Company B's order that names company A's customer 3 matches no `(B, 3)` row and is refused. The test `never lets a row point at another company's row` proves it.
- **Unique constraints:** they're per company, for example `UNIQUE (org_id, email)`. Two companies can both have a customer with the same email, but one company can't have it twice.
- **No companies table:** companies live in the auth database (D1), and Postgres can't check a key in another database.

Other constraints:
- `NOT NULL` on every column.
- `CHECK`: `quantity > 0`, prices `>= 0`, no blank names, and an email must look like an email.
- `ON DELETE CASCADE` from `order_items` to `orders`, because a line is part of its order.
- Deleting a product that has been sold is refused.

### The result

The demo company (`org_id = 'demo'`) has 4 categories, 12 customers, 12 products, 421 orders and 1,051 order lines. Revenue adds up to exactly the same total as the flat sheet. And the three anomalies are gone (the test `has none of the flat sheet's anomalies`):

- A new email is one row.
- Oat Milk can be added before anyone orders it.
- Cancelling SO-1421 keeps Rawal Bakers and Fruit Cake.

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers ||--o{ orders : "places"
    orders ||--|{ order_items : "contains"
    products ||--o{ order_items : "sold as"

    categories {
        text org_id PK
        int category_id PK
        text name "UNIQUE (org_id, name)"
    }
    customers {
        text org_id PK
        int customer_id PK
        text name
        text email "UNIQUE (org_id, email)"
        text city
    }
    products {
        text org_id PK, FK
        int product_id PK
        int category_id FK "(org_id, category_id)"
        text name "UNIQUE (org_id, name)"
        numeric price "catalog price today"
    }
    orders {
        text org_id PK, FK
        int order_id PK
        text order_number "UNIQUE (org_id, order_number)"
        int customer_id FK "(org_id, customer_id)"
        date order_date
    }
    order_items {
        text org_id PK, FK
        int order_id PK, FK "(org_id, order_id)"
        int product_id PK, FK "(org_id, product_id)"
        int quantity "CHECK > 0"
        numeric unit_price "price on the day of sale"
    }
```

### Getting the demo data into my own company

`scripts/seed.ts` copies the demo company's rows into one company, with the same IDs. That's safe because the company is part of every key. It refuses a company that already has data, so it never overwrites anything.

1. Sign in once (`npm run dev`, then connect with the MCP Inspector or Claude). This creates my company in D1.
2. Find my company's ID:
   ```
   npx wrangler d1 execute learn-mcp-step-05-auth --local --command "SELECT o.id, o.name FROM organization o JOIN member m ON m.organizationId = o.id JOIN user u ON u.id = m.userId WHERE u.email = '<my email>'"
   ```
3. Run `npm run seed -- <that id>`. This uses the dev branch from `.dev.vars`.

For the deployed server, use `--remote` in step 2 (the live D1). Then run `DATABASE_URL=<step-05 branch url> npm run seed -- <id>`, because the deployed Worker uses the `step-05` branch.

## Reflection

What I learnt: Database normalization, sql namespaces, composite keys, how migration runner works, sql joins.
What was hard: This was not that hard step, if you understand dbms and sql well.
What I will learn on my own: I will learn DBMS and SQL in more depth and practice more.
