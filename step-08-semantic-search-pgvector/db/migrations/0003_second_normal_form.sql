-- migrate:up

-- Second normal form (2NF)
--
-- The rule: 1NF, and every column that isn't part of the key depends on the
-- whole key, not on just part of it.
--
-- The 1NF key is (org_id, order_number, product_name). Where it breaks:
-- - order_date, customer_name, customer_email and customer_city depend on the
--   order alone (org_id, order_number), so they repeat on every line of it.
-- - category depends on the product alone (org_id, product_name), so it
--   repeats on every line that sold that product.
-- - unit_price and quantity are fine: they depend on the whole key, this
--   product on this order. (Ground Coffee sold at 2400.00 before June and
--   2650.00 after, so the price really belongs to the order line.)
--
-- The fix: one table per thing the key is about. An order, a product, and a
-- line that joins them. The primary keys are what each row is about, and the
-- foreign keys stop a line from pointing at an order or product that doesn't
-- exist.

CREATE TABLE staging.orders_2nf (
  org_id text NOT NULL,
  order_number text NOT NULL,
  order_date date NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  PRIMARY KEY (org_id, order_number)
);

CREATE TABLE staging.products_2nf (
  org_id text NOT NULL,
  product_name text NOT NULL,
  category text NOT NULL,
  -- The catalog price today: the most recent price it was sold at. The flat
  -- sheet never had this column, only the price on each line.
  list_price numeric(10, 2) NOT NULL,
  PRIMARY KEY (org_id, product_name)
);

CREATE TABLE staging.order_items_2nf (
  org_id text NOT NULL,
  order_number text NOT NULL,
  product_name text NOT NULL,
  unit_price numeric(10, 2) NOT NULL,
  quantity integer NOT NULL,
  PRIMARY KEY (org_id, order_number, product_name),
  FOREIGN KEY (org_id, order_number) REFERENCES staging.orders_2nf (org_id, order_number),
  FOREIGN KEY (org_id, product_name) REFERENCES staging.products_2nf (org_id, product_name)
);

-- DISTINCT keeps one row per order. If two lines of one order disagreed (two
-- dates, or two emails), DISTINCT would keep both, the primary key would
-- refuse the second, and the migration would stop rather than pick one.
INSERT INTO staging.orders_2nf (org_id, order_number, order_date, customer_name, customer_email, customer_city)
SELECT DISTINCT org_id, order_number, order_date, customer_name, customer_email, customer_city
FROM staging.sales_1nf;

-- The same check for products: a product filed under two categories would
-- break the primary key.
INSERT INTO staging.products_2nf (org_id, product_name, category, list_price)
SELECT
  p.org_id,
  p.product_name,
  p.category,
  (SELECT s.unit_price
   FROM staging.sales_1nf AS s
   WHERE s.org_id = p.org_id AND s.product_name = p.product_name
   ORDER BY s.order_date DESC, s.order_number DESC
   LIMIT 1)
FROM (SELECT DISTINCT org_id, product_name, category FROM staging.sales_1nf) AS p;

INSERT INTO staging.order_items_2nf (org_id, order_number, product_name, unit_price, quantity)
SELECT org_id, order_number, product_name, unit_price, quantity
FROM staging.sales_1nf;

-- migrate:down

DROP TABLE staging.order_items_2nf;
DROP TABLE staging.orders_2nf;
DROP TABLE staging.products_2nf;
