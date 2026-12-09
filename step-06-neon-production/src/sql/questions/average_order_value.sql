-- $1 is the company (org_id) from the signed-in user's token.
WITH order_totals AS (
  SELECT o.order_id, sum(i.unit_price * i.quantity) AS total, count(*) AS lines
  FROM orders o
  JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
  WHERE o.org_id = $1
  GROUP BY o.order_id
)
SELECT count(*)::int AS orders,
       round(coalesce(sum(total), 0), 2)::float8 AS revenue,
       round(coalesce(avg(total), 0), 2)::float8 AS average_order_value,
       round(coalesce(avg(lines), 0), 1)::float8 AS average_lines_per_order
FROM order_totals;
