-- The company's customers for the order form's customer list, by name.
-- $1 is the company (org_id) from the signed-in user's token.
-- $2: how many to return (the tool asks for one more than it shows, to know
--     whether the list was cut short).
SELECT name, email
FROM customers
WHERE org_id = $1
ORDER BY name, email
LIMIT $2;
