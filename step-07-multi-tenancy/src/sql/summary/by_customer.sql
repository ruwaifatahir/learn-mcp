-- Sales by customer for get_sales_summary, biggest revenue first.
-- $1 is the company (org_id) from the signed-in user's token.
-- $2, $3: first and last day to count, or null for no limit.
-- $4: how many customers to list.
--
-- Every row also carries the totals over ALL customers in the range: the
-- window sums (OVER ()) run before LIMIT cuts the list.
SELECT c.name AS customer, c.city,
       count(DISTINCT o.order_id)::int AS orders,
       sum(i.quantity)::int AS units,
       round(sum(i.unit_price * i.quantity), 2)::float8 AS revenue,
       count(*) OVER ()::int AS total_groups,
       sum(count(DISTINCT o.order_id)) OVER ()::int AS total_orders,
       sum(sum(i.quantity)) OVER ()::int AS total_units,
       round(sum(sum(i.unit_price * i.quantity)) OVER (), 2)::float8 AS total_revenue
FROM customers c
JOIN orders o ON o.org_id = c.org_id AND o.customer_id = c.customer_id
JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
WHERE c.org_id = $1
  AND ($2::date IS NULL OR o.order_date >= $2::date)
  AND ($3::date IS NULL OR o.order_date <= $3::date)
GROUP BY c.customer_id, c.name, c.city
ORDER BY revenue DESC, customer
LIMIT $4;
