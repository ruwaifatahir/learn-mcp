-- $1 is the company (org_id) from the signed-in user's token.
WITH flat AS (
  SELECT customer_name,
         count(*)::int AS rows,
         count(DISTINCT customer_email)::int AS emails,
         count(DISTINCT customer_city)::int AS cities
  FROM staging.flat_sales
  WHERE org_id = $1
  GROUP BY customer_name
), normalized AS (
  SELECT c.name, count(o.order_id)::int AS orders
  FROM customers c
  LEFT JOIN orders o ON o.org_id = c.org_id AND o.customer_id = c.customer_id
  WHERE c.org_id = $1
  GROUP BY c.customer_id, c.name
)
SELECT coalesce(flat.customer_name, normalized.name) AS customer,
       coalesce(flat.rows, 0) AS flat_rows_repeating_details,
       coalesce(flat.emails, 0) AS flat_emails,
       coalesce(flat.cities, 0) AS flat_cities,
       coalesce(normalized.orders, 0) AS normalized_orders,
       CASE
         WHEN flat.customer_name IS NULL THEN 'only the normalized design can hold a customer with no orders (insert anomaly)'
         WHEN flat.emails > 1 OR flat.cities > 1 THEN 'the flat copies disagree: an edit reached some rows and not others (update anomaly)'
         ELSE 'details stored ' || flat.rows || ' times in the flat sheet, once when normalized'
       END AS finding
FROM flat
FULL JOIN normalized ON normalized.name = flat.customer_name
ORDER BY customer
LIMIT 50;
