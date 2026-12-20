import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import pg from "pg";
import { MODEL, TEST_MODEL, checkVectors, savePolicyDocument, splitRules, testVector } from "../src/embeddings.ts";

/**
 * Loads a company's sales policies, one passage per numbered rule, and embeds
 * them and the company's product descriptions (book lesson 19.13).
 *
 *   npm run embed -- <orgId> policies/dunes
 *
 * Each .md file in the folder is one document, named after the file
 * ("discounts.md" is "discounts"). Running it again replaces the company's
 * file-loaded documents, and removes any whose file is gone; documents an
 * admin added with add_policy_document are kept.
 *
 * Embeddings come from bge-m3 on Workers AI, in one of two ways:
 *   - with WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN in .env, through
 *     the REST API (.env.example says how to make the token; they are not
 *     named CLOUDFLARE_*, because cf would pick a CLOUDFLARE_API_TOKEN up for
 *     deploys too);
 *   - without them, through `cf ai run`, using your own cf login
 *     (`npx cf auth login`), so no token has to exist at all.
 * EMBEDDINGS=test uses the test embedder instead, with no network.
 *
 * The data goes to the company's own database, chosen the way src/db.ts
 * chooses it: the shared database (DATABASE_URL), unless the company's row in
 * the tenants table names a dedicated one (DATABASE_URL_<binding>). So the
 * retailer's policies land in the retailer's database, where its searches look.
 */

/** Embeds texts with bge-m3 (REST API with a token, or cf with your login), or with the test embedder. */
export async function embedTexts(texts: string[]): Promise<{ model: string; vectors: number[][] }> {
  if (process.env.EMBEDDINGS === "test") return { model: TEST_MODEL, vectors: texts.map(testVector) };
  const account = process.env.WORKERS_AI_ACCOUNT_ID;
  const token = process.env.WORKERS_AI_API_TOKEN;
  // No token (or still the .env.example placeholder): ask cf, as you.
  if (!account || !token || token.startsWith("<")) {
    const cf = join(import.meta.dirname, "..", "node_modules", "cf", "bin", "cf");
    let output: string;
    try {
      output = execFileSync(process.execPath, [cf, "ai", "run", MODEL, "--body", JSON.stringify({ text: texts })], { stdio: ["ignore", "pipe", "pipe"] }).toString();
    } catch (error) {
      const message = String((error as { stderr?: Buffer }).stderr ?? error).trim();
      throw new Error(`cf ai run failed. Log in with \`npx cf auth login\`, or put a Workers AI token in .env (see .env.example).\n${message}`);
    }
    const body = JSON.parse(output.slice(output.indexOf("{"))) as { data?: unknown; result?: { data?: unknown } };
    return { model: MODEL, vectors: checkVectors(body.data ?? body.result?.data, texts.length) };
  }
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${MODEL}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ text: texts }),
  });
  const body = (await response.json().catch(() => ({}))) as { success?: boolean; result?: { data?: unknown }; errors?: { message?: string }[] };
  if (!response.ok || !body.success) {
    // Cloudflare's error messages, never the token.
    throw new Error(`Workers AI refused the request (${response.status}): ${body.errors?.map((e) => e.message).join("; ") || "no details"}`);
  }
  return { model: MODEL, vectors: checkVectors(body.result?.data, texts.length) };
}

/** The owner connection string for the company's own database, from the shared database's tenants table. */
export async function companyDatabaseUrl(orgId: string): Promise<string> {
  const shared = process.env.DATABASE_URL;
  if (!shared?.startsWith("postgres")) throw new Error("DATABASE_URL (the shared database's owner) is missing. See .env.example.");
  const client = await open(shared);
  try {
    await client.query("BEGIN READ ONLY");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const { rows } = await client.query<{ database: string | null }>("SELECT database FROM tenants WHERE org_id = $1", [orgId]);
    await client.query("COMMIT");
    const binding = rows[0]?.database;
    if (!binding) return shared;
    const url = process.env[`DATABASE_URL_${binding}`];
    if (!url?.startsWith("postgres")) throw new Error(`Company ${orgId} lives in its own database (${binding}), but DATABASE_URL_${binding} is not set.`);
    return url;
  } finally {
    await client.end();
  }
}

export async function open(url: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: url });
  // A dropped connection is reported, not an unhandled crash (see src/db.ts).
  client.on("error", (error) => console.error(`Connection error: ${error.message}`));
  await client.connect();
  return client;
}

// ---- run from the command line ---------------------------------------------------
if (process.argv[1]?.replace(/\\/g, "/").endsWith("scripts/embed.ts")) {
  const [orgId, folder] = process.argv.slice(2);
  if (!orgId || !folder || !/^[A-Za-z0-9_-]{1,64}$/.test(orgId)) {
    console.error("Usage: npm run embed -- <orgId> policies/<company folder>");
    process.exit(1);
  }
  let client: pg.Client | undefined;
  try {
    // 1. Read the documents and the products to embed, and embed them all,
    //    before any transaction opens: nothing waits on the network mid-write.
    const documents = readdirSync(folder)
      .filter((file) => file.endsWith(".md"))
      .map((file) => {
        const { title, rules } = splitRules(readFileSync(join(folder, file), "utf8"));
        if (!title || !rules.length) throw new Error(`${file} needs a "# Title" line and at least one numbered rule.`);
        // "policies/<company folder>/<file>" however the folder was typed
        // (relative, absolute, trailing slash), so the clean-up below can
        // always tell a file-loaded document from an admin's.
        return { id: file.slice(0, -3), title, source: `policies/${basename(resolve(folder))}/${file}`, rules };
      });
    const url = await companyDatabaseUrl(orgId);
    client = await open(url);
    await client.query("BEGIN READ ONLY");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    const { rows: products } = await client.query<{ product_id: number; description: string }>(
      "SELECT product_id, description FROM products WHERE org_id = $1 AND description IS NOT NULL ORDER BY product_id",
      [orgId],
    );
    await client.query("COMMIT");

    const embeddedDocs = [];
    for (const document of documents) embeddedDocs.push(await embedTexts(document.rules.map((rule) => rule.content)));
    const embeddedProducts = products.length ? await embedTexts(products.map((p) => p.description)) : { model: "", vectors: [] };

    // 2. Write everything in one transaction, as the company: row-level
    //    security checks each row, and a failure leaves the old data in place.
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    for (const [i, document] of documents.entries()) await savePolicyDocument(client, orgId, document, embeddedDocs[i]!);
    // File-loaded documents whose file is gone (the cascade removes their passages).
    const gone = await client.query(
      "DELETE FROM policy_documents WHERE org_id = $1 AND source LIKE 'policies/%' AND NOT (document_id = ANY($2))",
      [orgId, documents.map((d) => d.id)],
    );
    for (const [i, product] of products.entries()) {
      await client.query("UPDATE products SET description_embedding = $3::vector, description_model = $4 WHERE org_id = $1 AND product_id = $2", [
        orgId,
        product.product_id,
        JSON.stringify(embeddedProducts.vectors[i]),
        embeddedProducts.model,
      ]);
    }
    await client.query("COMMIT");

    // Counts only: the policies and descriptions are the company's data.
    const passages = documents.reduce((n, d) => n + d.rules.length, 0);
    const where = `${new URL(url).host}${new URL(url).pathname}`;
    console.log(
      `Company ${orgId}, on ${where}: ${documents.length} documents (${passages} passages) and ${products.length} product descriptions ` +
        `embedded with ${embeddedDocs[0]?.model ?? embeddedProducts.model}${gone.rowCount ? `; ${gone.rowCount} old document${gone.rowCount === 1 ? "" : "s"} removed` : ""}.`,
    );
  } catch (error) {
    await client?.query("ROLLBACK").catch(() => {});
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  } finally {
    await client?.end();
  }
}
