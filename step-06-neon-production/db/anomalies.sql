-- The three anomalies of the flat sales table (db/migrations/0001_flat_sales.sql).
-- An anomaly is a change the table makes hard or wrong, because one fact is
-- stored on many rows, or only on a row about something else.
--
-- Each one runs inside BEGIN ... ROLLBACK, so it changes nothing: run it as
-- often as you like. To run the file against your dev branch (needs Docker):
--
--   docker run --rm -i --env-file .dev.vars postgres:17 sh -c 'psql -X "$DATABASE_URL"' < db/anomalies.sql
--
-- This is not a migration: it lives outside db/migrations/, so the runner
-- never applies it.

\echo
\echo '== A first look: one fact, many rows =='
-- Chai Corner's email is stored once per order line, not once.
SELECT customer_name, customer_email, count(*) AS rows_holding_it
FROM staging.flat_sales
WHERE customer_name = 'Chai Corner'
GROUP BY customer_name, customer_email;

\echo
\echo '== 1. Update anomaly: changing one fact means changing many rows =='
BEGIN;
-- Chai Corner gets a new email. Someone filters the sheet to this year's
-- orders and changes those, the way you would in a spreadsheet.
UPDATE staging.flat_sales
SET customer_email = 'accounts@chaicorner.example'
WHERE customer_name = 'Chai Corner' AND order_date >= date '2026-01-01';
-- Now one customer has two emails, and nothing says which one is right.
SELECT customer_name, customer_email, count(*) AS rows
FROM staging.flat_sales
WHERE customer_name = 'Chai Corner'
GROUP BY customer_name, customer_email;
-- Every customer whose details disagree with themselves:
SELECT customer_name, count(DISTINCT customer_email) AS emails
FROM staging.flat_sales
GROUP BY customer_name
HAVING count(DISTINCT customer_email) > 1;
ROLLBACK;

\echo
\echo '== 2. Insert anomaly: a new product cannot be added until someone orders it =='
BEGIN;
-- The demo company starts selling oat milk. Nobody has ordered it yet, but
-- every row here is an order line, so there is no order number, date or
-- customer to give it. The insert fails.
INSERT INTO staging.flat_sales (org_id, product_name, category, unit_price, quantity)
VALUES ('demo', 'Oat Milk 1L', 'Dairy', '550.00', '0');
-- (The only way round it is a fake order line, which then counts in sales.
-- The same goes for a new customer who hasn't ordered yet.)
ROLLBACK;

\echo
\echo '== 3. Delete anomaly: deleting an order deletes a customer and a product =='
BEGIN;
-- Before: Rawal Bakers and Fruit Cake exist only on order SO-1421.
SELECT order_number, customer_name, customer_email, product_name, unit_price
FROM staging.flat_sales
WHERE customer_name = 'Rawal Bakers' OR product_name LIKE '%Fruit Cake%';
-- The order is cancelled, so its row is deleted.
DELETE FROM staging.flat_sales WHERE order_number = 'SO-1421';
-- After: the table no longer knows Rawal Bakers is a customer, what their
-- email is, or that Fruit Cake is sold, in which category or at what price.
SELECT
  (SELECT count(*) FROM staging.flat_sales WHERE customer_name = 'Rawal Bakers') AS rawal_bakers_rows,
  (SELECT count(*) FROM staging.flat_sales WHERE product_name LIKE '%Fruit Cake%') AS fruit_cake_rows;
ROLLBACK;

\echo
\echo '== Nothing was changed: =='
SELECT count(*) AS rows, count(DISTINCT customer_email) AS emails FROM staging.flat_sales;
