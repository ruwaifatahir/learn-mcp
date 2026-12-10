-- $1 is the company (org_id) from the signed-in user's token.
WITH flat AS (
  SELECT product_name, count(*)::int AS rows, count(DISTINCT unit_price)::int AS prices
  FROM staging.flat_sales
  WHERE org_id = $1
  GROUP BY product_name
), normalized AS (
  SELECT p.name, p.price, count(i.product_id)::int AS order_lines
  FROM products p
  LEFT JOIN order_items i ON i.org_id = p.org_id AND i.product_id = p.product_id
  WHERE p.org_id = $1
  GROUP BY p.product_id, p.name, p.price
)
SELECT coalesce(flat.product_name, normalized.name) AS product,
       coalesce(flat.rows, 0) AS flat_rows,
       coalesce(flat.prices, 0) AS flat_prices,
       coalesce(normalized.price, 0)::float8 AS normalized_catalog_price,
       coalesce(normalized.order_lines, 0) AS normalized_order_lines,
       CASE
         WHEN normalized.name IS NULL THEN 'not a real product: several products typed into one cell (1NF broken)'
         WHEN flat.product_name IS NULL THEN 'only the normalized design can list it: never sold (insert anomaly)'
         WHEN flat.prices > 1 THEN 'the flat sheet has ' || flat.prices || ' prices and nothing says which is today''s; '
                                || 'normalized keeps today''s price on products and each sale''s price on order_items'
         ELSE 'same'
       END AS finding
FROM flat
FULL JOIN normalized ON normalized.name = flat.product_name
ORDER BY product
LIMIT 50;
