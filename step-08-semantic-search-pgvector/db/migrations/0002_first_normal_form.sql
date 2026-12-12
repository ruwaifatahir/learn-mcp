-- migrate:up

-- First normal form (1NF)
--
-- The rule: every cell holds one value, and every row can be told apart by
-- its own data (a key), not by where it sits in the sheet.
--
-- Where staging.flat_sales breaks it:
-- - product_name, category, unit_price and quantity: six rows hold two values
--   each ("Basmati Rice 5kg, Cheddar Cheese 200g" / "2100.00, 980.00" / "3, 2").
--   You can't sum "3, 2" or find every row for Cheddar Cheese with "=".
-- - row_id is only a sheet row number. The real key is the data itself: one
--   row per product per order, so (org_id, order_number, product_name).
--
-- The fix: split each list into one row per product, give the numbers real
-- types, and make the real key the primary key. Everything else stays
-- repeated for now; 2NF and 3NF deal with that.

CREATE TABLE staging.sales_1nf (
  org_id text NOT NULL,
  order_number text NOT NULL,
  order_date date NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  product_name text NOT NULL,
  category text NOT NULL,
  unit_price numeric(10, 2) NOT NULL,
  quantity integer NOT NULL,
  PRIMARY KEY (org_id, order_number, product_name)
);

-- unnest() with four arrays walks them side by side: the first product with
-- the first category, price and quantity, and so on. If one cell had fewer
-- values than the others, unnest() fills the gap with NULL, NOT NULL refuses
-- it, and the whole migration rolls back instead of loading a half-guess.
INSERT INTO staging.sales_1nf
  (org_id, order_number, order_date, customer_name, customer_email, customer_city,
   product_name, category, unit_price, quantity)
SELECT
  f.org_id, f.order_number, f.order_date, f.customer_name, f.customer_email, f.customer_city,
  cell.product_name, cell.category, cell.unit_price::numeric(10, 2), cell.quantity::integer
FROM staging.flat_sales AS f
CROSS JOIN LATERAL unnest(
  string_to_array(f.product_name, ', '),
  string_to_array(f.category, ', '),
  string_to_array(f.unit_price, ', '),
  string_to_array(f.quantity, ', ')
) AS cell (product_name, category, unit_price, quantity);

-- migrate:down

DROP TABLE staging.sales_1nf;
