import { readFileSync } from "node:fs";
import { join } from "node:path";
import { THRESHOLD } from "../src/embeddings.ts";
import { companyDatabaseUrl, embedTexts, open } from "./embed.ts";

/**
 * The retrieval question set (book lesson 19.16), measured with the real
 * model on your dev branches:
 *
 *   npm run eval:retrieval -- dunes=<orgId> rivers=<orgId>
 *
 * Each question in evals/retrieval.json is asked as its company, with the
 * same SQL the search_sales_policy tool runs (src/sql/search/policy_passages.sql)
 * and the same threshold. It prints one line per question and the totals, and
 * fails (exit code 1) unless every answerable question finds its expected
 * rule in the top three and every off-topic question abstains. Record the
 * totals and your chosen threshold in NOTES.md.
 *
 * npm test runs the same set through the tool itself with the test embedder
 * (test/retrieval/retrieval.test.ts), which is what CI checks.
 */

export type Question = { company: string; question: string; expect: { document: string; line: number } | "abstain" };
export type Answer = { abstained: boolean; passages: { document: string; line: number }[] };

/** The two numbers the book measures, and whether the set passes (every question right). */
export function score(questions: Question[], answers: Answer[]) {
  const right = questions.map((q, i) => {
    const answer = answers[i]!;
    const expect = q.expect;
    if (expect === "abstain") return answer.abstained;
    return !answer.abstained && answer.passages.slice(0, 3).some((p) => p.document === expect.document && p.line === expect.line);
  });
  const answerable = questions.filter((q) => q.expect !== "abstain").length;
  const found = right.filter((ok, i) => ok && questions[i]!.expect !== "abstain").length;
  const offTopic = questions.length - answerable;
  const abstained = right.filter((ok, i) => ok && questions[i]!.expect === "abstain").length;
  return { right, found, answerable, abstained, offTopic, pass: found === answerable && abstained === offTopic };
}

// ---- run from the command line ---------------------------------------------------
if (process.argv[1]?.replace(/\\/g, "/").endsWith("scripts/eval-retrieval.ts")) {
  const root = join(import.meta.dirname, "..");
  const companies = Object.fromEntries(process.argv.slice(2).map((arg) => arg.split("=") as [string, string]));
  const { questions } = JSON.parse(readFileSync(join(root, "evals", "retrieval.json"), "utf8")) as { questions: Question[] };
  const searchSql = readFileSync(join(root, "src", "sql", "search", "policy_passages.sql"), "utf8");
  const missing = [...new Set(questions.map((q) => q.company))].filter((company) => !companies[company]);
  if (missing.length) {
    console.error(`Usage: npm run eval:retrieval -- dunes=<orgId> rivers=<orgId>   (missing: ${missing.join(", ")})`);
    process.exit(1);
  }

  try {
    const answers: Answer[] = [];
    const lines: string[] = [];
    let model = "";
    for (const q of questions) {
      const orgId = companies[q.company]!;
      const embedded = await embedTexts([q.question]);
      model = embedded.model;
      const client = await open(await companyDatabaseUrl(orgId));
      try {
        await client.query("BEGIN READ ONLY");
        await client.query("SELECT set_config('app.tenant_id', $1, true), set_config('hnsw.iterative_scan', 'strict_order', true)", [orgId]);
        const { rows } = await client.query<{ document: string; line: number; similarity: number }>(searchSql, [orgId, JSON.stringify(embedded.vectors[0]), model]);
        await client.query("COMMIT");
        const passages = rows.filter((row) => row.similarity >= THRESHOLD[model]!);
        answers.push({ abstained: passages.length === 0, passages });
        // The nearest three with their similarity, even below the threshold, to help choose it.
        lines.push(`${q.company.padEnd(7)} ${q.question.slice(0, 60).padEnd(60)} ${rows.map((r) => `${r.document}:${r.line}=${r.similarity.toFixed(3)}`).join("  ")}`);
      } finally {
        await client.end();
      }
    }
    const result = score(questions, answers);
    for (const [i, line] of lines.entries()) console.log(`${result.right[i] ? "PASS" : "FAIL"}  ${line}`);
    console.log(
      `\n${model}, threshold ${THRESHOLD[model]}: found in the top three ${result.found}/${result.answerable}, ` +
        `abstained when it should ${result.abstained}/${result.offTopic}. ${result.pass ? "PASS" : "FAIL"}`,
    );
    process.exitCode = result.pass ? 0 : 1;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
