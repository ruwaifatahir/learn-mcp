-- $1 is the company (org_id) from the signed-in user's token.
WITH flat AS (
  SELECT category,
         coalesce(sum(unit_price::numeric * quantity::int) FILTER (WHERE unit_price NOT LIKE '%,%'), 0) AS revenue
  FROM staging.flat_sales
  WHERE org_id = $1
  GROUP BY category
), normalized AS (
  SELECT c.name AS category,
         coalesce(sum(i.unit_price * i.quantity), 0) AS revenue
  FROM categories c
  LEFT JOIN products p ON p.org_id = c.org_id AND p.category_id = c.category_id
  LEFT JOIN order_items i ON i.org_id = p.org_id AND i.product_id = p.product_id
  WHERE c.org_id = $1
  GROUP BY c.name
)
SELECT coalesce(flat.category, normalized.category) AS category,
       coalesce(flat.revenue, 0)::float8 AS flat_revenue,
       coalesce(normalized.revenue, 0)::float8 AS normalized_revenue,
       CASE
         WHEN normalized.category IS NULL THEN 'not a real category: several categories typed into one cell (1NF broken)'
         WHEN flat.category IS NULL THEN 'only the normalized design can list it: no sales yet (insert anomaly)'
         WHEN flat.revenue <> normalized.revenue THEN 'flat total is short: some of its rows hold several products in one cell'
         ELSE 'same'
       END AS finding
FROM flat
FULL JOIN normalized ON normalized.category = flat.category
ORDER BY category
LIMIT 50;
