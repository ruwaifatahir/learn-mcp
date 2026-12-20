/**
 * Embeddings for search by meaning (book lessons 19.13 to 19.16, field guide
 * F4). An embedding is a list of 1,024 numbers that stands for what a piece
 * of text means: texts that mean similar things get lists that point in a
 * similar direction, and cosine distance (pgvector's <=>) measures the angle.
 *
 * This file has no Worker imports, so the Worker (src/search.ts) and the
 * scripts that run on your machine (scripts/embed.ts, scripts/eval-retrieval.ts)
 * share the same model names, test embedder, checks and rule splitter. If the
 * two sides embedded or split differently, a search would compare numbers
 * that don't match.
 */

/** The real model: BAAI's bge-m3 on Workers AI, 1,024 numbers per text. */
export const MODEL = "@cf/baai/bge-m3";
/** The test embedder below. Not a model: it only knows the words in its list. */
export const TEST_MODEL = "test-lexicon-v1";
export const DIMENSIONS = 1024;

/**
 * The lowest similarity (1 - cosine distance) a passage needs to count as an
 * answer. Below it the search abstains, because something is always nearest,
 * even to a question the policies don't cover. Each model spreads its
 * similarities differently, so each has its own.
 *
 * bge-m3: 0.55, tuned from `npm run eval:retrieval` (2026-12-18). The book
 * starts at 0.5. On the question set, the weakest right answer scored 0.638
 * and the closest off-topic question 0.441, so 0.55 sits near the middle of
 * that gap, about 0.1 from each. Re-measure whenever a policy or the model changes.
 */
export const THRESHOLD: Record<string, number> = {
  [MODEL]: 0.55,
  [TEST_MODEL]: 0.3,
};

/**
 * Throws unless there is one vector per text and each has exactly 1,024
 * finite numbers. A wrong length would fail at the vector(1024) column
 * anyway; failing here gives a clear message instead, before anything is stored.
 */
export function checkVectors(vectors: unknown, count: number): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== count) {
    throw new Error(`Expected ${count} embeddings, got ${Array.isArray(vectors) ? vectors.length : "none"}.`);
  }
  for (const vector of vectors) {
    if (!Array.isArray(vector) || vector.length !== DIMENSIONS || !vector.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new Error(`Every embedding must have exactly ${DIMENSIONS} numbers; got one with ${Array.isArray(vector) ? vector.length : 0}.`);
    }
  }
  return vectors as number[][];
}

/**
 * Words the test embedder treats as the same word, so a question can use
 * everyday words for what a rule says formally ("PO" for "purchase order",
 * "refund" for "return"). The real model learns this from text; the test
 * embedder only knows this list.
 */
const SAME_AS: Record<string, string[]> = {
  po: ["purchase", "order"],
  refund: ["return"],
  returned: ["return"],
  returning: ["return"],
  money: ["return"],
  off: ["discount"],
  cheaper: ["discount"],
  reduction: ["discount"],
  broken: ["damaged"],
  damage: ["damaged"],
  expired: ["expiry"],
  expires: ["expiry"],
  late: ["overdue"],
  pay: ["payment"],
  paid: ["payment"],
  invoice: ["payment"],
  owe: ["payment"],
  limit: ["credit"],
  approve: ["approval"],
  approves: ["approval"],
  manager: ["approval"],
  bulk: ["volume"],
  large: ["volume"],
  big: ["volume"],
};

/** Words too common to tell two rules apart. */
const STOP = new Set(
  "a an and are as at be by can do does for from has have how i if in is it its may must my of on or our the their this to up we what when who will with within you your any after before more than".split(" "),
);

/**
 * The test embedder: the same text always gives the same 1,024 numbers, with
 * no network and no Cloudflare account, so unit tests and CI can search.
 * Each word (after the SAME_AS list) adds 1 to one of 1,024 slots, picked by
 * a hash of the word; the list is then scaled to length 1. Two texts are
 * close when they share words. That's much cruder than bge-m3, which is why
 * it has its own threshold and the real model is measured separately.
 */
export function testVector(text: string): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  for (const raw of text.toLowerCase().match(/[a-z]+|\d+/g) ?? []) {
    // A light plural rule: "returns" and "days" count as "return" and "day".
    const word = raw.length > 3 && raw.endsWith("s") && !raw.endsWith("ss") ? raw.slice(0, -1) : raw;
    if (STOP.has(word)) continue;
    for (const same of SAME_AS[word] ?? [word]) {
      // FNV-1a, a short and well-known string hash.
      let hash = 0x811c9dc5;
      for (let i = 0; i < same.length; i++) hash = Math.imul(hash ^ same.charCodeAt(i), 0x01000193);
      vector[(hash >>> 0) % DIMENSIONS]! += 1;
    }
  }
  const length = Math.hypot(...vector);
  return length === 0 ? vector : vector.map((n) => n / length);
}

/**
 * Splits a policy document into one passage per numbered rule ("3. Returns
 * are accepted within..."). The title is the first "# " line. Each rule keeps
 * its line number in the document, counting the title and blank lines, so a
 * citation ("Discounts, line 4") points where a person reading the file looks.
 */
export function splitRules(markdown: string): { title: string; rules: { line: number; content: string }[] } {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const title = lines.find((line) => line.startsWith("# "))?.slice(2).trim() ?? "";
  const rules = lines.flatMap((text, index) => (/^\d+\.\s+\S/.test(text.trim()) ? [{ line: index + 1, content: text.trim() }] : []));
  return { title, rules };
}

/**
 * Saves one policy document and its passages for a company, replacing any
 * earlier version: the document row is updated, its old passages deleted and
 * the new ones inserted. Used by add_policy_document (src/search.ts) and
 * npm run embed (scripts/embed.ts), so both store passages the same way.
 * The caller runs it inside one transaction with the company set, so row-level
 * security checks every row, and a failure leaves the old version in place.
 * Returns how many old passages it replaced (0 for a new document).
 */
export async function savePolicyDocument(
  client: { query(sql: string, values: unknown[]): Promise<{ rowCount: number | null }> },
  orgId: string,
  document: { id: string; title: string; source: string; rules: { line: number; content: string }[] },
  embedded: { model: string; vectors: number[][] },
): Promise<number> {
  await client.query(
    `INSERT INTO policy_documents (org_id, document_id, title, source) VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id, document_id) DO UPDATE SET title = EXCLUDED.title, source = EXCLUDED.source, updated_at = now()`,
    [orgId, document.id, document.title, document.source],
  );
  const removed = await client.query("DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2", [orgId, document.id]);
  // All passages in one statement: the rows travel as one JSON array, and
  // each embedding as text ('[0.1, ...]'), which pgvector reads as a vector.
  const rows = document.rules.map((rule, i) => ({ line: rule.line, content: rule.content, embedding: JSON.stringify(embedded.vectors[i]) }));
  await client.query(
    `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
     SELECT $1, $2, r.line, r.content, r.embedding::vector, $3
     FROM json_to_recordset($4::json) AS r (line integer, content text, embedding text)`,
    [orgId, document.id, embedded.model, JSON.stringify(rows)],
  );
  return removed.rowCount ?? 0;
}
