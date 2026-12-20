-- $1 is the company (org_id) from the signed-in user's token.
SELECT p.name AS product, c.name AS category,
       coalesce(sum(i.quantity), 0)::int AS units,
       round(coalesce(sum(i.unit_price * i.quantity), 0), 2)::float8 AS revenue
FROM products p
JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
LEFT JOIN order_items i ON i.org_id = p.org_id AND i.product_id = p.product_id
WHERE p.org_id = $1
GROUP BY p.product_id, p.name, c.name
ORDER BY units, product
LIMIT 5;
