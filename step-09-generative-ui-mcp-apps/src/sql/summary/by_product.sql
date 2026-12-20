-- Sales by product for get_sales_summary, biggest revenue first.
-- $1 is the company (org_id) from the signed-in user's token.
-- $2, $3: first and last day to count, or null for no limit.
-- $4: how many products to list.
--
-- Every row also carries the totals over ALL products in the range: the window
-- sums (OVER ()) run before LIMIT cuts the list. Orders are counted once more
-- on their own, because one order can hold several products.
SELECT p.name AS product, c.name AS category,
       count(DISTINCT o.order_id)::int AS orders,
       sum(i.quantity)::int AS units,
       round(sum(i.unit_price * i.quantity), 2)::float8 AS revenue,
       count(*) OVER ()::int AS total_groups,
       (SELECT count(*) FROM orders t
        WHERE t.org_id = $1
          AND ($2::date IS NULL OR t.order_date >= $2::date)
          AND ($3::date IS NULL OR t.order_date <= $3::date))::int AS total_orders,
       sum(sum(i.quantity)) OVER ()::int AS total_units,
       round(sum(sum(i.unit_price * i.quantity)) OVER (), 2)::float8 AS total_revenue
FROM order_items i
JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
WHERE i.org_id = $1
  AND ($2::date IS NULL OR o.order_date >= $2::date)
  AND ($3::date IS NULL OR o.order_date <= $3::date)
GROUP BY p.product_id, p.name, c.name
ORDER BY revenue DESC, product
LIMIT $4;
