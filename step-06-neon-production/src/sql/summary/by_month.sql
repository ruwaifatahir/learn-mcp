-- Sales by month for get_sales_summary, oldest first.
-- $1 is the company (org_id) from the signed-in user's token.
-- $2, $3: first and last day to count, or null for no limit.
-- $4: how many months to list, the most recent ones.
--
-- Every row also carries the totals over ALL months in the range, not only
-- the listed ones: the window sums (OVER ()) run before LIMIT cuts the list.
SELECT *
FROM (
  SELECT to_char(o.order_date, 'YYYY-MM') AS month,
         count(DISTINCT o.order_id)::int AS orders,
         sum(i.quantity)::int AS units,
         round(sum(i.unit_price * i.quantity), 2)::float8 AS revenue,
         count(*) OVER ()::int AS total_groups,
         sum(count(DISTINCT o.order_id)) OVER ()::int AS total_orders,
         sum(sum(i.quantity)) OVER ()::int AS total_units,
         round(sum(sum(i.unit_price * i.quantity)) OVER (), 2)::float8 AS total_revenue
  FROM orders o
  JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
  WHERE o.org_id = $1
    AND ($2::date IS NULL OR o.order_date >= $2::date)
    AND ($3::date IS NULL OR o.order_date <= $3::date)
  GROUP BY month
  ORDER BY month DESC
  LIMIT $4
) AS recent_months
ORDER BY month;
