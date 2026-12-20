-- $1 is the company (org_id) from the signed-in user's token.
SELECT o.order_number,
       to_char(o.order_date, 'YYYY-MM-DD') AS date,
       c.name AS customer,
       count(*)::int AS lines,
       round(sum(i.unit_price * i.quantity), 2)::float8 AS total
FROM orders o
JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
WHERE o.org_id = $1
GROUP BY o.order_id, o.order_number, o.order_date, c.name
ORDER BY o.order_date DESC, o.order_number DESC
LIMIT 10;
