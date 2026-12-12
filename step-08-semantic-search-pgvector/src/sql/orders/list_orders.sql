-- One page of the company's orders, newest first, with optional filters.
-- $1 is the company (org_id) from the signed-in user's token.
-- $2, $3: first and last order date, or null for no limit.
-- $4: an ILIKE pattern for the customer's name, or null.
-- $5: an ILIKE pattern for a product on the order, or null.
-- $6, $7: the cursor, the date and order_id of the last order on the previous
--         page, or null for the first page.
-- $8: how many orders to return (the tool asks for one more than a page, to
--     know whether another page follows).
--
-- Keyset pagination: each page starts just after the previous page's last
-- (order_date, order_id), so it stays fast however deep you page, and an
-- order added meanwhile doesn't shift or repeat rows the way OFFSET would.
-- The totals are added up only for the orders on this page.
WITH matching AS (
  SELECT o.org_id, o.order_id, o.order_number, o.order_date, o.customer_id
  FROM orders o
  JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
  WHERE o.org_id = $1
    AND ($2::date IS NULL OR o.order_date >= $2::date)
    AND ($3::date IS NULL OR o.order_date <= $3::date)
    AND ($4::text IS NULL OR c.name ILIKE $4::text)
    AND ($5::text IS NULL OR EXISTS (
      SELECT 1
      FROM order_items fi
      JOIN products fp ON fp.org_id = fi.org_id AND fp.product_id = fi.product_id
      WHERE fi.org_id = o.org_id AND fi.order_id = o.order_id AND fp.name ILIKE $5::text
    ))
), page AS (
  SELECT *
  FROM matching
  WHERE $6::date IS NULL OR (order_date, order_id) < ($6::date, $7::int)
  ORDER BY order_date DESC, order_id DESC
  LIMIT $8
)
SELECT p.order_id,
       p.order_number,
       to_char(p.order_date, 'YYYY-MM-DD') AS order_date,
       c.name AS customer,
       c.city,
       count(*)::int AS lines,
       sum(i.quantity)::int AS units,
       round(sum(i.unit_price * i.quantity), 2)::float8 AS total,
       (SELECT count(*) FROM matching)::int AS matching_orders
FROM page p
JOIN customers c ON c.org_id = p.org_id AND c.customer_id = p.customer_id
JOIN order_items i ON i.org_id = p.org_id AND i.order_id = p.order_id
GROUP BY p.order_id, p.order_number, p.order_date, c.name, c.city
ORDER BY p.order_date DESC, p.order_id DESC;
