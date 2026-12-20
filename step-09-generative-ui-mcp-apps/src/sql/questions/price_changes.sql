-- $1 is the company (org_id) from the signed-in user's token.
SELECT p.name AS product,
       p.price::float8 AS catalog_price,
       min(i.unit_price)::float8 AS lowest_sold_price,
       max(i.unit_price)::float8 AS highest_sold_price,
       count(*) FILTER (WHERE i.unit_price <> p.price)::int AS lines_at_other_price
FROM products p
JOIN order_items i ON i.org_id = p.org_id AND i.product_id = p.product_id
WHERE p.org_id = $1
GROUP BY p.product_id, p.name, p.price
HAVING count(*) FILTER (WHERE i.unit_price <> p.price) > 0
ORDER BY product;
