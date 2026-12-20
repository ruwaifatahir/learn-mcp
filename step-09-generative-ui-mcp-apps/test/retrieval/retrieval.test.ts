/// <reference types="vite/client" />
import { env, exports } from "cloudflare:workers";
import pg from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { score, type Answer, type Question } from "../../scripts/eval-retrieval.ts";
import { mcpClient, signUp } from "../setup/mcp";
import { loadPolicies } from "../setup/search";
import questionSet from "../../evals/retrieval.json?raw";

// The retrieval question set in CI (book lesson 19.16). Every question in
// evals/retrieval.json is asked through the real search_sales_policy tool,
// as its company: Dunes on the shared database, Rivers on its own. With the
// test embedder, every answerable question must find its expected rule in the
// top three, and every off-topic one must abstain; one miss fails the build.
// npm run eval:retrieval measures the same set with bge-m3.

const { questions } = JSON.parse(questionSet) as { questions: Question[] };

async function companyUser(name: string) {
  const user = await signUp(name);
  return { ...user, ...mcpClient((request) => exports.default.fetch(request), user.token) };
}

let shared: pg.Client;
let retailerDb: pg.Client;
const companies: Record<string, Awaited<ReturnType<typeof companyUser>>> = {};

beforeAll(async () => {
  shared = new pg.Client({ connectionString: env.TEST_OWNER_DATABASE_URL });
  retailerDb = new pg.Client({ connectionString: env.TEST_RETAILER_OWNER_DATABASE_URL });
  for (const client of [shared, retailerDb]) {
    client.on("error", () => {}); // see src/db.ts
    await client.connect();
  }
  [companies.dunes, companies.rivers] = await Promise.all([companyUser("Dunes"), companyUser("Rivers")]);
  await shared.query("INSERT INTO tenants (org_id, tier, database) VALUES ($1, 'enterprise', 'HYPERDRIVE_RETAILER')", [companies.rivers!.orgId]);
  await loadPolicies(shared, companies.dunes!.orgId, "dunes");
  await loadPolicies(retailerDb, companies.rivers!.orgId, "rivers");
});

afterAll(async () => {
  await shared?.end();
  await retailerDb?.end();
});

it("has twelve questions: five answerable and one off-topic for each company", () => {
  for (const company of ["dunes", "rivers"]) {
    const own = questions.filter((q) => q.company === company);
    expect(own.filter((q) => q.expect !== "abstain"), company).toHaveLength(5);
    expect(own.filter((q) => q.expect === "abstain"), company).toHaveLength(1);
  }
});

it("finds every answerable question's rule in the top three, and abstains on every off-topic one", async () => {
  const answers: Answer[] = [];
  for (const q of questions) {
    const result = await companies[q.company]!.call("search_sales_policy", { question: q.question });
    answers.push(result.structuredContent as Answer);
  }
  const result = score(questions, answers);
  // The questions that failed, by text, so a failure says which ones.
  const failed = questions.filter((_, i) => !result.right[i]).map((q) => `${q.company}: ${q.question}`);
  expect(failed).toEqual([]);
  expect({ found: result.found, abstained: result.abstained }).toEqual({ found: 10, abstained: 2 });
});
