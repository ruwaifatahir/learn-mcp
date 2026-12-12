-- $1 is the company (org_id) from the signed-in user's token.
SELECT c.name AS customer, c.city,
       count(DISTINCT o.order_id)::int AS orders,
       round(sum(i.unit_price * i.quantity), 2)::float8 AS revenue
FROM customers c
JOIN orders o ON o.org_id = c.org_id AND o.customer_id = c.customer_id
JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
WHERE c.org_id = $1
GROUP BY c.customer_id, c.name, c.city
ORDER BY revenue DESC, customer
LIMIT 10;
