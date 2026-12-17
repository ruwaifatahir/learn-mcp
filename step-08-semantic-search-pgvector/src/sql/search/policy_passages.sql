-- The three policy passages nearest in meaning to a question, for one company.
--   $1  the company (from the verified token, never from the model)
--   $2  the question's embedding, as '[0.01, -0.2, ...]' (1,024 numbers)
--   $3  the model that made it: only passages from the same model compare
-- <=> is cosine distance (0 = same meaning, 1 = unrelated); similarity is
-- 1 - distance. ORDER BY the distance itself, with LIMIT, is the shape an
-- HNSW index can serve. The threshold is applied by the caller, so it can
-- also report how close the nearest passage came.
SELECT p.document_id AS document,
       d.title,
       p.line,
       p.content AS text,
       (1 - (p.embedding <=> $2::vector))::float8 AS similarity
FROM policy_passages AS p
JOIN policy_documents AS d ON d.org_id = p.org_id AND d.document_id = p.document_id
WHERE p.org_id = $1 AND p.embedding_model = $3
ORDER BY p.embedding <=> $2::vector
LIMIT 3;
