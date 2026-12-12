-- migrate:up

-- A change to the data, not to the tables: Margalla Foods moved from
-- Islamabad to Rawalpindi on 1 September 2026.
--
-- Whoever kept the old spreadsheet typed the new city on the orders after the
-- move and left the earlier rows as they were (fixing every old row of a
-- spreadsheet is exactly the chore people skip). So the flat sheet now says
-- both: one customer, two cities, and nothing in the sheet says which is
-- current. That is the update anomaly in real life.
--
-- In the normalized design the city is stored once, on the customer, so the
-- move is one UPDATE of one row, and every order shows the current city.

UPDATE staging.flat_sales
SET customer_city = 'Rawalpindi'
WHERE org_id = 'demo' AND customer_email = 'buying@margalla.example' AND order_date >= date '2026-09-01';

UPDATE customers
SET city = 'Rawalpindi'
WHERE org_id = 'demo' AND email = 'buying@margalla.example';

-- migrate:down

UPDATE staging.flat_sales
SET customer_city = 'Islamabad'
WHERE org_id = 'demo' AND customer_email = 'buying@margalla.example';

UPDATE customers
SET city = 'Islamabad'
WHERE org_id = 'demo' AND email = 'buying@margalla.example';
