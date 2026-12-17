-- migrate:up

-- Search by meaning (book lessons 19.13 to 19.16): each company's sales
-- policies, one passage per numbered rule, and a description for each
-- product, each with an embedding from the same model (src/embeddings.ts).
--
-- The vectors live in Neon beside the rows they describe, under the same
-- row-level security, so a search can only ever see the signed-in company's
-- rows. There is no separate vector database to keep in step. Like every
-- migration this runs on every tenant database (npm run migrate:all), so the
-- retailer's own database gets the same tables.

-- pgvector: the vector type, the <=> cosine distance operator and HNSW
-- indexes. It is enabled per database, not per Neon project.
CREATE EXTENSION IF NOT EXISTS vector;

-- One row per policy document. document_id is a short name, such as
-- "discounts"; source says where it came from (a file under policies/, or
-- the add_policy_document tool).
CREATE TABLE policy_documents (
  org_id      text NOT NULL CHECK (org_id <> ''),
  document_id text NOT NULL CHECK (document_id ~ '^[a-z0-9-]{1,40}$'),
  title       text NOT NULL CHECK (btrim(title) <> ''),
  source      text NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

-- One row per numbered rule. `line` is the rule's line in the document,
-- counted the way the book counts it (title and blank lines included), so a
-- citation points at the right line. The company and the embedding sit on
-- the same row: the book found that keeping them apart loses results.
-- embedding_model says which model made the numbers: a search only compares
-- a question with passages from the same model.
CREATE TABLE policy_passages (
  org_id          text NOT NULL,
  document_id     text NOT NULL,
  line            integer NOT NULL CHECK (line > 0),
  content         text NOT NULL CHECK (btrim(content) <> ''),
  embedding       vector(1024) NOT NULL,
  embedding_model text NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  -- Deleting a document deletes its passages, so a replaced document leaves
  -- no old rules behind.
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- Products get a plain description and its embedding, for find_products.
ALTER TABLE products
  ADD COLUMN description text CHECK (btrim(description) <> ''),
  ADD COLUMN description_embedding vector(1024),
  ADD COLUMN description_model text;

-- HNSW indexes with vector_cosine_ops, the operator class for <=>. At a few
-- dozen rows per company Postgres reads every row anyway (an exact search);
-- the index matters once a company has thousands, and it is slow to add later.
CREATE INDEX policy_passages_embedding ON policy_passages USING hnsw (embedding vector_cosine_ops);
CREATE INDEX products_description_embedding ON products USING hnsw (description_embedding vector_cosine_ops);

-- The same guard as every business table (migrations 0007 and 0009):
-- Postgres itself keeps each company to its own rows, the owner included.
ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy_documents FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy_passages FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The connector reads them for searches and replaces a document's passages
-- for add_policy_document. No one may TRUNCATE them (see migration 0006).
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents, policy_passages TO stockroom_connector;
DO $$
DECLARE t record;
BEGIN
  FOR t IN SELECT tablename, tableowner FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('policy_documents', 'policy_passages') LOOP
    EXECUTE format('REVOKE TRUNCATE ON %I FROM %I', t.tablename, t.tableowner);
  END LOOP;
END
$$;

-- A description for each of the demo company's products (db/migrations/0001).
-- Row-level security is forced on products, so set the company first.
-- npm run seed copies these to your company; npm run embed embeds them.
SELECT set_config('app.tenant_id', 'demo', true);
UPDATE products AS p
SET description = d.description
FROM (VALUES
  ('Green Tea 100 bags', 'Light green tea in 100 individual bags, for cafes and offices that serve hot drinks all day.'),
  ('Ground Coffee 500g', 'Medium roast ground coffee for filter machines and cafetieres, sold in a resealable bag.'),
  ('Mango Juice 1L', 'Sweet mango drink in a one litre carton, served chilled in summer.'),
  ('UHT Milk 1L', 'Long-life milk that keeps unopened without a fridge, for tea, coffee and cooking.'),
  ('Cheddar Cheese 200g', 'Mature cheddar block for sandwiches and cooking, kept in the fridge.'),
  ('Butter 200g', 'Salted butter for spreading on bread and for baking, kept in the fridge.'),
  ('Sandwich Bread', 'Soft sliced white loaf baked fresh each morning, best eaten within three days.'),
  ('Rusk 400g', 'Crisp twice-baked biscuits that keep for months, eaten with tea at breakfast.'),
  ('Basmati Rice 5kg', 'Long-grain aged rice in a five kilogram sack, for biryani and pulao in restaurant kitchens.'),
  ('Cooking Oil 5L', 'Refined vegetable oil in a five litre tin, for frying and everyday cooking.'),
  ('Red Lentils 1kg', 'Split red lentils that cook quickly into daal, a dry staple that stores for a year.'),
  ('Fruit Cake 1kg', 'Rich seasonal cake with dried fruit and nuts, sold as a gift in winter.')
) AS d (name, description)
WHERE p.org_id = 'demo' AND p.name = d.name;

-- migrate:down

DROP INDEX IF EXISTS products_description_embedding;
ALTER TABLE products
  DROP COLUMN IF EXISTS description_model,
  DROP COLUMN IF EXISTS description_embedding,
  DROP COLUMN IF EXISTS description;
DROP TABLE IF EXISTS policy_passages;
DROP TABLE IF EXISTS policy_documents;
DROP EXTENSION IF EXISTS vector;
