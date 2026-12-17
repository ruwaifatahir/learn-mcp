-- The five products whose descriptions are nearest in meaning to what the
-- user described, for one company. $1, $2 and $3 as in policy_passages.sql.
-- Prices are cast to float8 so they reach the model as JSON numbers.
SELECT p.product_id,
       p.name,
       c.name AS category,
       p.price::float8 AS price,
       p.description,
       (1 - (p.description_embedding <=> $2::vector))::float8 AS similarity
FROM products AS p
JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
WHERE p.org_id = $1 AND p.description_model = $3 AND p.description_embedding IS NOT NULL
ORDER BY p.description_embedding <=> $2::vector
LIMIT 5;
