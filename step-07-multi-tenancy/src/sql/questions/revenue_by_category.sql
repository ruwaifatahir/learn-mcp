-- $1 is the company (org_id) from the signed-in user's token.
SELECT c.name AS category,
       sum(i.quantity)::int AS units,
       round(sum(i.unit_price * i.quantity), 2)::float8 AS revenue,
       round(100 * sum(i.unit_price * i.quantity) / sum(sum(i.unit_price * i.quantity)) OVER (), 1)::float8 AS share_percent
FROM order_items i
JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
WHERE i.org_id = $1
GROUP BY c.name
ORDER BY revenue DESC;
