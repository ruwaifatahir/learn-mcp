-- The company's products and their current catalog prices, for the order
-- form's product lists, by name. The price is only shown as an estimate:
-- create_order charges the price at the moment it saves the order.
-- $1 is the company (org_id) from the signed-in user's token.
-- $2: how many to return (one more than shown, as in form_customers.sql).
SELECT name, price::float8 AS price
FROM products
WHERE org_id = $1
ORDER BY name
LIMIT $2;
