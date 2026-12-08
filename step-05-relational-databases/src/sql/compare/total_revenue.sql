-- $1 is the company (org_id) from the signed-in user's token.
WITH flat AS (
  SELECT count(*)::int AS rows,
         count(*) FILTER (WHERE unit_price LIKE '%,%')::int AS rows_with_several_values,
         coalesce(sum(unit_price::numeric * quantity::int) FILTER (WHERE unit_price NOT LIKE '%,%'), 0) AS revenue
  FROM staging.flat_sales
  WHERE org_id = $1
), normalized AS (
  SELECT count(*)::int AS order_lines,
         coalesce(sum(unit_price * quantity), 0) AS revenue
  FROM order_items
  WHERE org_id = $1
)
SELECT flat.rows AS flat_rows,
       normalized.order_lines AS normalized_order_lines,
       flat.rows_with_several_values AS flat_rows_with_several_values,
       flat.revenue::float8 AS flat_revenue,
       normalized.revenue::float8 AS normalized_revenue,
       (normalized.revenue - flat.revenue)::float8 AS flat_is_short_by
FROM flat, normalized;
