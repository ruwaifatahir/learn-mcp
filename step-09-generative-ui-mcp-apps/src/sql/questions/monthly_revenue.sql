-- $1 is the company (org_id) from the signed-in user's token.
SELECT to_char(o.order_date, 'YYYY-MM') AS month,
       count(DISTINCT o.order_id)::int AS orders,
       round(sum(i.unit_price * i.quantity), 2)::float8 AS revenue
FROM orders o
JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
WHERE o.org_id = $1
GROUP BY month
ORDER BY month;
