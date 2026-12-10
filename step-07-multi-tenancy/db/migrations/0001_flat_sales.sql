-- migrate:up

-- The starting point: Stockroom's demo customer kept its sales in one big
-- spreadsheet, and this is that sheet loaded as it is. One row per order
-- line, and every row repeats the customer's name, email and city and the
-- product's name, category and price. A few rows squeeze several products
-- into one cell ("Green Tea 100 bags, Butter 200g").
--
-- It sits in its own schema, "staging", because it is raw imported data, not
-- the design the tools will use. Later migrations normalise it, step by step,
-- into proper tables (1NF, 2NF, 3NF).

CREATE SCHEMA staging;

CREATE TABLE staging.flat_sales (
  -- The spreadsheet's row number: the only thing that tells two rows apart.
  row_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- The company the data belongs to. Every business row carries one; "demo"
  -- is the demo company the next migrations build on.
  org_id text NOT NULL,
  order_number text NOT NULL,
  order_date date NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  -- Text, not numbers, because that is what the cells hold: a merged row says
  -- "650.00, 760.00" and "3, 5". Splitting them is the first normal form's job.
  product_name text NOT NULL,
  category text NOT NULL,
  unit_price text NOT NULL,
  quantity text NOT NULL
);

-- A year of orders (1 December 2025 to 30 November 2026), made from fixed
-- arithmetic rather than random(), so every database gets exactly the same rows
-- and later tests can check known totals.
INSERT INTO staging.flat_sales
  (org_id, order_number, order_date, customer_name, customer_email, customer_city,
   product_name, category, unit_price, quantity)
WITH customers (id, name, email, city) AS (
  VALUES
    (1, 'Chai Corner', 'orders@chaicorner.example', 'Lahore'),
    (2, 'Bean There Cafe', 'hello@beanthere.example', 'Karachi'),
    (3, 'Green Valley Mart', 'purchasing@greenvalley.example', 'Islamabad'),
    (4, 'Sunrise Superstore', 'accounts@sunrise.example', 'Faisalabad'),
    (5, 'The Daily Grind', 'team@dailygrind.example', 'Lahore'),
    (6, 'Al-Noor General Store', 'alnoor.store@mail.example', 'Multan'),
    (7, 'Clifton Deli', 'orders@cliftondeli.example', 'Karachi'),
    (8, 'Margalla Foods', 'buying@margalla.example', 'Islamabad'),
    (9, 'Canal View Cafe', 'canalview@mail.example', 'Lahore'),
    (10, 'Hyderabad Wholesale', 'sales@hydwholesale.example', 'Hyderabad'),
    (11, 'Peshawar Pantry', 'info@peshawarpantry.example', 'Peshawar')
),
products (id, name, category, price) AS (
  VALUES
    (1, 'Green Tea 100 bags', 'Beverages', 650.00),
    (2, 'Ground Coffee 500g', 'Beverages', 2400.00),
    (3, 'Mango Juice 1L', 'Beverages', 420.00),
    (4, 'UHT Milk 1L', 'Dairy', 290.00),
    (5, 'Cheddar Cheese 200g', 'Dairy', 980.00),
    (6, 'Butter 200g', 'Dairy', 760.00),
    (7, 'Sandwich Bread', 'Bakery', 220.00),
    (8, 'Rusk 400g', 'Bakery', 350.00),
    (9, 'Basmati Rice 5kg', 'Pantry', 2100.00),
    (10, 'Cooking Oil 5L', 'Pantry', 2900.00),
    (11, 'Red Lentils 1kg', 'Pantry', 480.00)
),
orders AS (
  SELECT
    o,
    'SO-' || (1000 + o) AS order_number,
    -- 420 orders spread over 365 days: most days one, some two.
    date '2025-12-01' + (o - 1) * 365 / 420 AS order_date,
    -- Customers 1 to 6 come up twice as often: the big accounts.
    1 + (o * 7) % 17 % 11 AS customer_id,
    1 + o % 4 AS line_count
  FROM generate_series(1, 420) AS o
),
lines AS (
  SELECT
    orders.*,
    l,
    -- Different products within one order (7l mod 11 never repeats for l = 1..4).
    1 + (o * 5 + l * 7) % 11 AS product_id,
    -- 1 to 12 of each, and 4 more in December, the busy month.
    1 + (o * 3 + l * 11) % 12 + CASE WHEN extract(month FROM order_date) = 12 THEN 4 ELSE 0 END AS qty
  FROM orders, generate_series(1, orders.line_count) AS l
)
SELECT
  'demo',
  lines.order_number,
  lines.order_date,
  c.name,
  c.email,
  c.city,
  -- Normally one line per row. For every 53rd order, someone typed the first
  -- two lines into one row, so those cells hold two values each.
  string_agg(p.name, ', ' ORDER BY l),
  string_agg(p.category, ', ' ORDER BY l),
  -- Ground coffee went up from 2400.00 to 2650.00 on 1 June 2026, so its
  -- price on a row is the price on the day of that order.
  string_agg(
    (CASE WHEN p.id = 2 AND lines.order_date >= date '2026-06-01' THEN 2650.00 ELSE p.price END)::text,
    ', ' ORDER BY l),
  string_agg(qty::text, ', ' ORDER BY l)
FROM lines
JOIN customers c ON c.id = lines.customer_id
JOIN products p ON p.id = lines.product_id
GROUP BY lines.o, lines.order_number, lines.order_date, c.name, c.email, c.city,
  CASE WHEN lines.o % 53 = 0 AND l <= 2 THEN 0 ELSE l END
ORDER BY lines.o, min(l);

-- One last order, the only one from a new customer, for a seasonal product
-- nobody else has bought. (The delete anomaly in db/anomalies.sql uses it.)
INSERT INTO staging.flat_sales
  (org_id, order_number, order_date, customer_name, customer_email, customer_city,
   product_name, category, unit_price, quantity)
VALUES
  ('demo', 'SO-1421', date '2026-11-30', 'Rawal Bakers', 'rawalbakers@mail.example', 'Rawalpindi',
   'Fruit Cake 1kg', 'Bakery', '1850.00', '4');

-- migrate:down

DROP SCHEMA staging CASCADE;
