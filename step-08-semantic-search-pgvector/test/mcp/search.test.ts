import { env, exports } from "cloudflare:workers";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyDemoData } from "../../scripts/seed.ts";
import { mcpClient, signIn, signUp, textOf } from "../setup/mcp";
import { loadPolicies } from "../setup/search";

// The search tools (src/search.ts), with the test embedder: a cited answer,
// an abstention, products by meaning, and add_policy_document for admins.
// One company is shared-tier and one is on its own database, so the tools
// are shown to search where each company's passages really are.

async function companyUser(name: string) {
  const user = await signUp(name);
  return { ...user, ...mcpClient((request) => exports.default.fetch(request), user.token) };
}

async function ownerOf(url: string) {
  const client = new pg.Client({ connectionString: url });
  client.on("error", () => {}); // see src/db.ts
  await client.connect();
  return client;
}

let shared: pg.Client;
let retailerDb: pg.Client;
let dunes: Awaited<ReturnType<typeof companyUser>>;
let rivers: Awaited<ReturnType<typeof companyUser>>;

beforeAll(async () => {
  shared = await ownerOf(env.TEST_OWNER_DATABASE_URL);
  retailerDb = await ownerOf(env.TEST_RETAILER_OWNER_DATABASE_URL);
  [dunes, rivers] = await Promise.all([companyUser("Dua"), companyUser("Rafay")]);
  // Rivers moves to its own database, and its policies are loaded there.
  await shared.query("INSERT INTO tenants (org_id, tier, database) VALUES ($1, 'enterprise', 'HYPERDRIVE_RETAILER')", [rivers.orgId]);
  await copyDemoData(shared, dunes.orgId);
  await copyDemoData(retailerDb, rivers.orgId);
  await loadPolicies(shared, dunes.orgId, "dunes");
  await loadPolicies(retailerDb, rivers.orgId, "rivers");
});

afterAll(async () => {
  await shared?.end();
  await retailerDb?.end();
});

describe("search_sales_policy", () => {
  it("returns the rule that answers, with its document, title and line to cite", async () => {
    const result = await dunes.call("search_sales_policy", { question: "How much discount can a salesperson give without asking anyone?" });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent?.abstained).toBe(false);
    const passages = result.structuredContent?.passages as { document: string; title: string; line: number; text: string }[];
    expect(passages[0]).toMatchObject({ document: "discounts", title: "Discounts", line: 5 });
    expect(passages[0]!.text).toContain("10% off");
    expect(passages.length).toBeLessThanOrEqual(3);
    expect(textOf(result)).toContain("Discounts, line 5");
  });

  it("abstains when no passage is close enough, and tells the model not to guess", async () => {
    const result = await dunes.call("search_sales_policy", { question: "What is the wifi password in the office?" });
    expect(result.structuredContent).toMatchObject({ abstained: true, passages: [] });
    expect(textOf(result)).toContain("do not answer it");
  });

  it("answers an enterprise company from its own database, with its own rules", async () => {
    const result = await rivers.call("search_sales_policy", { question: "What is the largest discount allowed on a sale?" });
    const passages = result.structuredContent?.passages as { text: string }[];
    expect(passages[0]!.text).toContain("12%");
    expect(JSON.stringify(result)).not.toContain("20%"); // Dunes' limit
  });

  it("says when a company has no policies yet", async () => {
    const empty = await companyUser("Nida");
    const result = await empty.call("search_sales_policy", { question: "How much discount can I give?" });
    expect(result.structuredContent).toMatchObject({ abstained: true, passages: [] });
    expect(textOf(result)).toContain("no sales policies loaded");
  });

  it("says the search needs re-indexing when the passages came from another model", async () => {
    const other = await companyUser("Omar");
    await copyDemoData(shared, other.orgId);
    await loadPolicies(shared, other.orgId, "dunes");
    await shared.query("UPDATE policy_passages SET embedding_model = 'some-older-model' WHERE org_id = $1", [other.orgId]);
    const result = await other.call("search_sales_policy", { question: "How much discount can a salesperson give?" });
    expect(result.structuredContent?.abstained).toBe(true);
    expect(textOf(result)).toContain("npm run embed");
  });

  it("refuses a question that is too long", async () => {
    const result = await dunes.call("search_sales_policy", { question: "discount ".repeat(80) });
    expect(result.isError).toBe(true);
  });
});

describe("find_products", () => {
  it("finds a product by what it does, not its name", async () => {
    const result = await dunes.call("find_products", { description: "milk that keeps without a fridge" });
    const products = result.structuredContent?.products as { name: string; category: string; price: number }[];
    expect(products[0]).toMatchObject({ name: "UHT Milk 1L", category: "Dairy", price: 290 });
  });

  it("returns no products, and says so, when nothing is close", async () => {
    const result = await dunes.call("find_products", { description: "a laptop charger" });
    expect(result.structuredContent?.products).toEqual([]);
    expect(textOf(result)).toContain("no product matches");
  });
});

describe("add_policy_document", () => {
  const DELIVERY_V1 = "# Delivery charges\n\n1. Orders over PKR 20,000 are delivered free within the city.\n2. Smaller orders pay a delivery charge of PKR 500.";
  const DELIVERY_V2 = "# Delivery charges\n\n1. Every delivery is free, whatever the order size.";

  it("refuses a member, and saves nothing", async () => {
    const member = await signUp("Maha");
    await dunes.call("add_company_member", { email: member.email });
    // Connected again in Dua's company, where Maha is now a plain member.
    const asMember = mcpClient((request) => exports.default.fetch(request), (await signIn(member.email, dunes.orgId)).token);
    const refused = await asMember.call("add_policy_document", { document_id: "delivery-charges", title: "Delivery charges", text: DELIVERY_V1 });
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain("Forbidden (403)");
    const search = await dunes.call("search_sales_policy", { question: "Is delivery free for large orders?" });
    expect(JSON.stringify(search)).not.toContain("Delivery charges");
  });

  it("saves an admin's document as one passage per rule, then searches it", async () => {
    const saved = await dunes.call("add_policy_document", { document_id: "delivery-charges", title: "Delivery charges", text: DELIVERY_V1 });
    expect(saved.structuredContent).toEqual({ document: "delivery-charges", title: "Delivery charges", passages: 2, replaced: false });
    const search = await dunes.call("search_sales_policy", { question: "Is delivery free for orders over PKR 20,000 in the city?" });
    expect(search.structuredContent?.passages).toContainEqual(expect.objectContaining({ document: "delivery-charges", line: 3 }));
  });

  it("replaces the earlier version, so its old rules are gone", async () => {
    const saved = await dunes.call("add_policy_document", { document_id: "delivery-charges", title: "Delivery charges", text: DELIVERY_V2 });
    expect(saved.structuredContent).toMatchObject({ passages: 1, replaced: true });
    expect(textOf(saved)).toBe('Saved "Delivery charges" (delivery-charges) with 1 rule, replacing the earlier version\'s 2 rules.');
    await shared.query("BEGIN");
    await shared.query("SELECT set_config('app.tenant_id', $1, true)", [dunes.orgId]);
    const { rows } = await shared.query("SELECT line, content FROM policy_passages WHERE org_id = $1 AND document_id = 'delivery-charges' ORDER BY line", [dunes.orgId]);
    await shared.query("COMMIT");
    expect(rows).toEqual([{ line: 3, content: "1. Every delivery is free, whatever the order size." }]);
  });

  it("explains what is wrong with a document it can't save", async () => {
    const noRules = await dunes.call("add_policy_document", { document_id: "notes", title: "Notes", text: "Just some text, with no numbered rules." });
    expect(noRules.isError).toBe(true);
    expect(textOf(noRules)).toContain("no numbered rules");

    const many = Array.from({ length: 41 }, (_, i) => `${i + 1}. Rule ${i + 1}.`).join("\n");
    const tooMany = await dunes.call("add_policy_document", { document_id: "too-many", title: "Too many", text: many });
    expect(tooMany.isError).toBe(true);
    expect(textOf(tooMany)).toContain("limit is 40");

    const tooLarge = await dunes.call("add_policy_document", { document_id: "too-large", title: "Too large", text: `1. ${"x".repeat(8000)}` });
    expect(tooLarge.isError).toBe(true);
    expect(textOf(tooLarge)).toContain("longer than 8,000 characters. Split it into smaller documents");
    // Nothing of it was stored.
    const after = await dunes.call("search_sales_policy", { question: "Too large xxxx" });
    expect(JSON.stringify(after)).not.toContain("too-large");

    const badName = await dunes.call("add_policy_document", { document_id: "Not A Slug", title: "Bad", text: "1. A rule." });
    expect(badName.isError).toBe(true);
  });
});
