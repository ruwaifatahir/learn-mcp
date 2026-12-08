-- $1 is the company (org_id) from the signed-in user's token.
SELECT c.name AS customer, c.email, c.city,
       coalesce(to_char(max(o.order_date), 'YYYY-MM-DD'), 'never') AS last_order
FROM customers c
LEFT JOIN orders o ON o.org_id = c.org_id AND o.customer_id = c.customer_id
WHERE c.org_id = $1
GROUP BY c.customer_id, c.name, c.email, c.city
HAVING max(o.order_date) IS NULL OR max(o.order_date) < current_date - 90
ORDER BY max(o.order_date) NULLS FIRST, customer;
