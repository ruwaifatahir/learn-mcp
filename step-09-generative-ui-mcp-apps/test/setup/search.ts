/// <reference types="vite/client" />
import type pg from "pg";
import { TEST_MODEL, savePolicyDocument, splitRules, testVector } from "../../src/embeddings";

// The policy files, read at build time: the tests run inside the Workers
// runtime, which can't read files from your disk.
const FILES = import.meta.glob("../../policies/*/*.md", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

/**
 * What `npm run embed -- <orgId> policies/<company>` does, with the test
 * embedder: loads the company's policy files as passages and embeds its
 * product descriptions. `client` is an owner connection to the company's own
 * database (the shared one, or the retailer's for Rivers).
 */
export async function loadPolicies(client: pg.Client, orgId: string, company: "dunes" | "rivers"): Promise<void> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    for (const [path, markdown] of Object.entries(FILES).filter(([path]) => path.includes(`/policies/${company}/`))) {
      const { title, rules } = splitRules(markdown);
      const id = path.split("/").pop()!.slice(0, -3);
      await savePolicyDocument(client, orgId, { id, title, source: `policies/${company}/${id}.md`, rules }, {
        model: TEST_MODEL,
        vectors: rules.map((rule) => testVector(rule.content)),
      });
    }
    const { rows } = await client.query<{ product_id: number; description: string }>(
      "SELECT product_id, description FROM products WHERE org_id = $1 AND description IS NOT NULL",
      [orgId],
    );
    for (const row of rows) {
      await client.query("UPDATE products SET description_embedding = $3::vector, description_model = $4 WHERE org_id = $1 AND product_id = $2", [
        orgId,
        row.product_id,
        JSON.stringify(testVector(row.description)),
        TEST_MODEL,
      ]);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}
