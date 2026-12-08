-- $1 is the company (org_id) from the signed-in user's token.
SELECT p.name AS product, c.name AS category,
       sum(i.quantity)::int AS units,
       round(sum(i.unit_price * i.quantity), 2)::float8 AS revenue
FROM order_items i
JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
WHERE i.org_id = $1
GROUP BY p.product_id, p.name, c.name
ORDER BY revenue DESC, product
LIMIT 10;
