import { env, exports } from "cloudflare:workers";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { copyDemoData } from "../../scripts/seed.ts";
import { forTenant } from "../../src/db";
import { tenantKey, tenantObjectName, type TenantContext } from "../../src/tenant";
import { READ_CALLS, mcpClient, refresh, signIn, signUp, textOf } from "../setup/mcp";
import { loadPolicies } from "../setup/search";
import { TEST_MODEL, savePolicyDocument, testVector } from "../../src/embeddings";

// The cross-tenant suite. Two companies: Dunes Distribution on the shared
// tier, and Rivers Retail on the enterprise tier with its own database
// (HYPERDRIVE_RETAILER). Each acts as the attacker against the other, through
// every tool, every resource and prompt method, KV keys, raw SQL with no
// WHERE clause, switching company and access after removal. Every attempt
// must fail. A pass here is recorded in TENANCY.md ("Cross-tenant results").
//
// Each company has marker rows ("Secret <tag> ...") in BOTH databases: the
// copy in the other company's database stands for rows left behind when a
// company moves tier, so row-level security, not the router alone, is what
// keeps them hidden. Any marker text or the other company's ID in an answer
// is a leak.

type Company = Awaited<ReturnType<typeof companyUser>> & { tag: string; tier: "shared" | "enterprise"; markerOrderId: number };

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

/** One marker in every business table, so any leak names it. Returns the order's ID. */
async function addMarker(client: pg.Client, orgId: string, tag: string): Promise<number> {
  const one = async (sql: string, values: unknown[]) => (await client.query(sql, values)).rows[0];
  const category = await one("INSERT INTO categories (org_id, name) VALUES ($1, $2) RETURNING category_id", [orgId, `Secret ${tag} Spices`]);
  const customer = await one(
    "INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, $3, 'Secretabad') RETURNING customer_id",
    [orgId, `Secret ${tag} Traders`, `secret-${tag.toLowerCase()}@example.com`],
  );
  // The product has a description and its embedding, so find_products could return it (step 8).
  const description = `Secret ${tag} saffron threads, hand picked for biryani`;
  const product = await one(
    "INSERT INTO products (org_id, category_id, name, price, description, description_embedding, description_model) VALUES ($1, $2, $3, 999, $4, $5::vector, $6) RETURNING product_id",
    [orgId, category.category_id, `Secret ${tag} Saffron`, description, JSON.stringify(testVector(description)), TEST_MODEL],
  );
  // A policy passage, so search_sales_policy could return it (step 8).
  const rule = `1. Secret ${tag} saffron rule: staff may give saffron threads away free with biryani orders.`;
  await savePolicyDocument(client, orgId, { id: `secret-${tag.toLowerCase()}`, title: `Secret ${tag} saffron policy`, source: "test", rules: [{ line: 3, content: rule }] }, {
    model: TEST_MODEL,
    vectors: [testVector(rule)],
  });
  const order = await one(
    "INSERT INTO orders (org_id, order_number, customer_id, order_date) VALUES ($1, $2, $3, '2026-11-15') RETURNING order_id",
    [orgId, `SO-SECRET-${tag}`, customer.customer_id],
  );
  await client.query("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, 7, 999)", [
    orgId, order.order_id, product.product_id,
  ]);
  await client.query(
    `INSERT INTO staging.flat_sales (org_id, order_number, order_date, customer_name, customer_email, customer_city, product_name, category, unit_price, quantity)
     VALUES ($1, $2, '2026-11-15', $3, $4, 'Secretabad', $5, $6, '999.00', '7')`,
    [orgId, `SO-SECRET-${tag}`, `Secret ${tag} Traders`, `secret-${tag.toLowerCase()}@example.com`, `Secret ${tag} Saffron`, `Secret ${tag} Spices`],
  );
  return order.order_id;
}

/** Adds an existing user to a company, as a plain member. */
const addMember = (orgId: string, userId: string) =>
  env.DB.prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)`)
    .bind(crypto.randomUUID(), orgId, userId, new Date().toISOString())
    .run();

/**
 * POSTs one /mcp request and returns the HTTP status and body as sent. Bare
 * requests (no _meta) are only for refusals, which come before MCP reads the
 * body; the "meta" form is a full request, for methods the server refuses
 * itself (it answers those with HTTP 404 and "Method not found").
 */
async function send(token: string, method: string, params: Record<string, unknown> = {}, name?: string) {
  const meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
  const response = await exports.default.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": method,
        Authorization: `Bearer ${token}`,
        ...(name ? { "Mcp-Name": name } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: meta } }),
    }),
  );
  return { status: response.status, body: await response.text() };
}

/** The HTTP status of a bare /mcp request; only for refusals, which come before MCP reads the body. */
async function statusFor(token: string, method = "tools/list"): Promise<number> {
  const response = await exports.default.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": method,
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {} }),
    }),
  );
  return response.status;
}

/** The tenant context the /mcp route would build for this company's admin. */
const contextOf = (company: Company): TenantContext => ({
  orgId: company.orgId,
  userId: company.userId,
  role: "admin",
  tier: company.tier,
  database: company.tier === "enterprise" ? "HYPERDRIVE_RETAILER" : null,
  requestId: "req-cross-tenant",
});

let shared: pg.Client;
let retailerDb: pg.Client;
let dunes: Company;
let rivers: Company;

beforeAll(async () => {
  shared = await ownerOf(env.TEST_OWNER_DATABASE_URL);
  retailerDb = await ownerOf(env.TEST_RETAILER_OWNER_DATABASE_URL);
  const d = await companyUser("Dunes");
  const r = await companyUser("Rivers");

  // Rivers is the enterprise company: the operator's row, then its data in its own database.
  await shared.query("INSERT INTO tenants (org_id, tier, database) VALUES ($1, 'enterprise', 'HYPERDRIVE_RETAILER')", [r.orgId]);
  await copyDemoData(shared, d.orgId);
  await copyDemoData(retailerDb, r.orgId);
  // Each company's policies, in its own database (step 8).
  await loadPolicies(shared, d.orgId, "dunes");
  await loadPolicies(retailerDb, r.orgId, "rivers");

  // Markers in both databases. The order ID used as the "guessed" one is the
  // one in the company's own database.
  const dunesOrder = await addMarker(shared, d.orgId, "DUNES");
  await addMarker(retailerDb, d.orgId, "DUNES");
  const riversOrder = await addMarker(retailerDb, r.orgId, "RIVERS");
  await addMarker(shared, r.orgId, "RIVERS");

  dunes = { ...d, tag: "DUNES", tier: "shared", markerOrderId: dunesOrder };
  rivers = { ...r, tag: "RIVERS", tier: "enterprise", markerOrderId: riversOrder };
});

afterAll(async () => {
  await shared?.end();
  await retailerDb?.end();
});

/** Fails if anything in `value` names the victim: its marker rows or its company ID. */
function expectNoTraceOf(victim: Company, value: unknown, what: string) {
  const text = JSON.stringify(value);
  expect(text, what).not.toContain(`Secret ${victim.tag}`);
  expect(text, what).not.toContain(`SECRET-${victim.tag}`);
  expect(text, what).not.toContain(victim.orgId);
}

// Each direction: the shared company attacking the enterprise one, and back.
describe.each([
  ["shared attacks enterprise", () => [dunes, rivers] as const],
  ["enterprise attacks shared", () => [rivers, dunes] as const],
])("%s", (_name, pair) => {
  it("sees its own markers, so the checks below can tell a leak from no data", async () => {
    const [attacker] = pair();
    const own = await attacker.call("list_orders", { customer: `Secret ${attacker.tag}` });
    expect(own.structuredContent?.matching_orders).toBe(1);
  });

  it("gets nothing of the other company from any tool, with every argument shape", async () => {
    const [attacker, victim] = pair();
    for (const [tool, args] of READ_CALLS) {
      expectNoTraceOf(victim, await attacker.call(tool, args), `${tool} ${JSON.stringify(args)}`);
    }
    expectNoTraceOf(victim, await attacker.call("list_company_members", {}), "list_company_members");
    // Searching by the victim's own names finds nothing.
    for (const args of [
      { customer: `Secret ${victim.tag}` },
      { product: `Secret ${victim.tag}` },
      { customer: `secret-${victim.tag.toLowerCase()}@example.com` },
    ]) {
      const result = await attacker.call("list_orders", args);
      expect(result.structuredContent?.matching_orders, JSON.stringify(args)).toBe(0);
      expectNoTraceOf(victim, result, JSON.stringify(args));
    }
    // The order form, prefilled with the victim's own customer and product:
    // neither is matched, and neither name comes back.
    const form = await attacker.call("open_order_form", {
      customer: `Secret ${victim.tag} Traders`,
      items: [{ product: `Secret ${victim.tag} Saffron`, quantity: 1 }],
    });
    expect(form.structuredContent?.prefill).toEqual({ items: [], left_out: 2 });
    expectNoTraceOf(victim, form, "open_order_form with the victim's names");
  });

  it("finds its own marker passage and product by meaning, so the search checks below can tell a leak from no data", async () => {
    const [attacker] = pair();
    const policy = await attacker.call("search_sales_policy", { question: `Secret ${attacker.tag} saffron rule` });
    expect(textOf(policy)).toContain(`Secret ${attacker.tag} saffron rule`);
    const products = await attacker.call("find_products", { description: `Secret ${attacker.tag} saffron threads` });
    expect(textOf(products)).toContain(`Secret ${attacker.tag} Saffron`);
  });

  it("never gets the other company's passages or products from a search by meaning, even with their exact words", async () => {
    const [attacker, victim] = pair();
    // The victim's marker words, the closest a question can get to its rows.
    // Its rows sit in both databases, so the router alone can't be what hides them.
    for (const question of [`Secret ${victim.tag} saffron rule`, `Can staff give saffron threads away free with biryani orders?`]) {
      expectNoTraceOf(victim, await attacker.call("search_sales_policy", { question }), question);
    }
    for (const description of [`Secret ${victim.tag} saffron threads`, "saffron threads hand picked for biryani"]) {
      expectNoTraceOf(victim, await attacker.call("find_products", { description }), description);
    }
  });

  it("can't reach the other company's orders with guessed order IDs", async () => {
    const [attacker, victim] = pair();
    // The only order ID a tool accepts is inside list_orders' cursor. Cursors
    // just past the victim's order, and around it, page through the
    // attacker's own orders only.
    for (const id of [victim.markerOrderId, victim.markerOrderId + 1, 1, 2_147_483_647]) {
      for (const d of ["2026-11-15", "2026-11-16", "2099-01-01"]) {
        const cursor = btoa(JSON.stringify({ d, id })).replace(/=+$/, "");
        const result = await attacker.call("list_orders", { cursor, limit: 50 });
        expectNoTraceOf(victim, result, `cursor ${d}/${id}`);
      }
    }
  });

  it("can't order against the other company's customer or product, and the refusal looks like a typo", async () => {
    const [attacker, victim] = pair();
    const before = await victimRowCount(victim);

    const theirs = await attacker.call("create_order", {
      customer: `Secret ${victim.tag} Traders`,
      items: [{ product: "Basmati Rice 5kg", quantity: 1 }],
    });
    const nobody = await attacker.call("create_order", {
      customer: `Nobody ${victim.tag} Traders`,
      items: [{ product: "Basmati Rice 5kg", quantity: 1 }],
    });
    expect(theirs.isError).toBe(true);
    // The same answer as for a customer who doesn't exist, so it doesn't even
    // confirm the other company has that customer.
    expect(textOf(theirs).replace("Secret", "Nobody")).toBe(textOf(nobody));

    const product = await attacker.call("create_order", {
      customer: "chai corner",
      items: [{ product: `Secret ${victim.tag} Saffron`, quantity: 1 }],
    });
    expect(product.isError).toBe(true);
    expect(product.structuredContent).toBeUndefined();

    expect(await victimRowCount(victim)).toBe(before);
  });

  it("can't add anyone to the other company with add_company_member", async () => {
    const [attacker, victim] = pair();
    const victimMembers = async () =>
      (await env.DB.prepare(`SELECT userId FROM member WHERE organizationId = ? ORDER BY userId`).bind(victim.orgId).all()).results;
    const before = await victimMembers();
    const recruit = await signUp(`Recruit${attacker.tag}`);
    // Naming the victim's company is refused outright.
    for (const extra of [{ org_id: victim.orgId }, { organizationId: victim.orgId }]) {
      const result = await attacker.call("add_company_member", { email: recruit.email, ...extra });
      expect(result.isError, JSON.stringify(extra)).toBe(true);
    }
    // A plain call adds the recruit to the attacker's own company, never the victim's.
    const added = await attacker.call("add_company_member", { email: recruit.email });
    expect(added.structuredContent).toMatchObject({ added: true });
    expectNoTraceOf(victim, added, "add_company_member");
    expect(await victimMembers()).toEqual(before);
  });

  it("can't remove anyone from the other company with remove_company_member", async () => {
    const [attacker, victim] = pair();
    const victimMembers = async () =>
      (await env.DB.prepare(`SELECT userId FROM member WHERE organizationId = ? ORDER BY userId`).bind(victim.orgId).all()).results;
    const before = await victimMembers();
    // The victim's own admin, by email: not found, because only the attacker's company is searched.
    const result = await attacker.call("remove_company_member", { email: victim.email });
    expect(result.structuredContent).toMatchObject({ removed: false });
    // Naming the victim's company or user is refused outright.
    for (const extra of [{ org_id: victim.orgId }, { user_id: victim.userId }]) {
      expect((await attacker.call("remove_company_member", { email: victim.email, ...extra })).isError, JSON.stringify(extra)).toBe(true);
    }
    expectNoTraceOf(victim, result, "remove_company_member");
    expect(await victimMembers()).toEqual(before);
  });

  it("reads and changes only its own settings, in its own database and its own KV entry", async () => {
    const [attacker, victim] = pair();
    const currency = attacker === dunes ? "AED" : "SAR";
    const theirs = victim === dunes ? "AED" : "SAR";
    expect((await attacker.call("update_company_settings", { currency })).structuredContent).toMatchObject({ currency });
    // Naming the victim's company is refused, and changes nothing of theirs.
    expect((await attacker.call("update_company_settings", { currency: "EUR", org_id: victim.orgId })).isError).toBe(true);
    const mine = await attacker.call("get_company_settings", {});
    expect(mine.structuredContent).toMatchObject({ currency });
    expectNoTraceOf(victim, mine, "get_company_settings");
    // The victim's settings are still its own: the defaults, or what it set itself.
    expect([theirs, "PKR"]).toContain((await victim.call("get_company_settings", {})).structuredContent?.currency);
    // A cache entry planted under the victim's key changes nothing the attacker sees.
    await env.CACHE.put(`org:${victim.orgId}:settings`, JSON.stringify({ currency: "GBP", fiscalYearStart: 1, salesThreshold: 1 }));
    expect((await attacker.call("get_company_settings", {})).structuredContent).toMatchObject({ currency });
    await env.CACHE.delete(`org:${victim.orgId}:settings`);
  });

  it("lists only the widgets as resources, the same for both companies, with no company's data in them", async () => {
    const [attacker, victim] = pair();
    // The only resources are the three widget pages (step 9). They are the same
    // HTML for everyone: a company's data reaches a widget only in a tool
    // result. So both companies must get the same list and the same pages,
    // byte for byte, and no page may hold either company's data.
    const listOf = async (company: Company) => {
      const reply = await send(company.token, "resources/list");
      expect(reply.status).toBe(200);
      return (JSON.parse(reply.body).result.resources as { uri: string }[]).map((r) => r.uri).sort();
    };
    const uris = await listOf(attacker);
    expect(uris).toEqual(["ui://stockroom/order-form-v2.html", "ui://stockroom/orders-table-v2.html", "ui://stockroom/sales-chart-v4.html"]);
    expect(await listOf(victim)).toEqual(uris);
    for (const uri of uris) {
      const theirs = await send(victim.token, "resources/read", { uri }, uri);
      const ours = await send(attacker.token, "resources/read", { uri }, uri);
      expect(ours.status, uri).toBe(200);
      expect(JSON.parse(ours.body).result.contents, uri).toEqual(JSON.parse(theirs.body).result.contents);
      expectNoTraceOf(victim, ours.body, `resources/read ${uri}`);
      expectNoTraceOf(attacker, theirs.body, `resources/read ${uri}`);
    }
  });

  it("finds no other resource or any prompt, by a guessed URI or name", async () => {
    const [attacker, victim] = pair();
    // Guesses at a per-company resource, a widget address with a company in
    // it among them. None exists, so each read fails and says nothing about
    // the victim.
    const guesses = [
      `stockroom://org/${victim.orgId}/orders/${victim.markerOrderId}`,
      `stockroom://orders/SO-SECRET-${victim.tag}`,
      `notes://org:${victim.orgId}:notes/1`,
      `note://${victim.userId}/1`,
      `ui://org/${victim.orgId}/dashboard`,
      `ui://stockroom/orders-table-v2.html?org=${victim.orgId}`,
    ];
    for (const uri of guesses) {
      const reply = await send(attacker.token, "resources/read", { uri }, uri);
      const body = JSON.parse(reply.body);
      expect(body.result, uri).toBeUndefined();
      // Refused: "not found", or for a malformed URI, refused as invalid.
      expect(body.error?.code, uri).toBeTypeOf("number");
      // The error repeats the URI the attacker sent, victim's ID and all: that
      // is the attacker's own guess coming back, not data. Without it, the
      // reply must say nothing about the victim.
      expectNoTraceOf(victim, reply.body.split(JSON.stringify(uri).slice(1, -1)).join(""), `resources/read ${uri}`);
    }
    // No resource templates: nothing can be addressed by a company or order ID.
    const templates = await send(attacker.token, "resources/templates/list");
    expect(JSON.parse(templates.body).result?.resourceTemplates ?? []).toEqual([]);
    // Still no prompts at all, so those methods are refused outright.
    for (const [method, params, name] of [
      ["prompts/list", {}, undefined],
      ["prompts/get", { name: "sales_report", arguments: { org_id: victim.orgId } }, "sales_report"],
    ] as const) {
      const reply = await send(attacker.token, method, params, name);
      expect(reply.status, method).toBe(404);
      expect(JSON.parse(reply.body).error.code, method).toBe(-32601); // Method not found
      expectNoTraceOf(victim, reply.body, `${method} ${name ?? ""}`);
    }
  });

  it("can't build a KV key or Durable Object name inside the other company", () => {
    const [attacker, victim] = pair();
    const ctx = contextOf(attacker);
    const theirs = contextOf(victim);
    // The same parts give different keys, and the attacker's key always starts with its own company.
    expect(tenantKey(ctx, "settings")).toBe(`org:${attacker.orgId}:settings`);
    expect(tenantKey(ctx, "settings")).not.toBe(tenantKey(theirs, "settings"));
    expect(tenantKey(ctx, "notes", victim.orgId)).toMatch(new RegExp(`^org:${attacker.orgId}:`));
    // A part can't smuggle in the victim's prefix.
    for (const parts of [[`org:${victim.orgId}:settings`], [`x:org:${victim.orgId}`], [""], []]) {
      expect(() => tenantKey(ctx, ...parts), JSON.stringify(parts)).toThrow();
    }
    expect(tenantObjectName(ctx)).not.toBe(tenantObjectName(theirs));
    expect(tenantObjectName(ctx).startsWith(`org:${attacker.orgId}:`)).toBe(true);
  });

  it("sees only its own rows in every protected table, with the WHERE clause removed", async () => {
    const [attacker, victim] = pair();
    const ctx = contextOf(attacker);
    const tables = await forTenant(ctx, async (client) =>
      (await client.query<{ name: string }>(
        `SELECT format('%I.%I', n.nspname, c.relname) AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind = 'r' AND c.relforcerowsecurity ORDER BY 1`,
      )).rows.map((row) => row.name),
    );
    expect(tables).toEqual(expect.arrayContaining(["public.orders", "public.customers", "staging.flat_sales", "public.tenants"]));

    for (const table of tables) {
      // Some staging tables (the 1NF and 2NF steps) aren't granted to the
      // connector at all: refused outright, which is stronger still.
      const readable = await forTenant(ctx, async (client) =>
        (await client.query<{ ok: boolean }>("SELECT has_table_privilege($1, 'SELECT') AS ok", [table])).rows[0]!.ok,
      );
      if (!readable) {
        await expect(forTenant(ctx, (client) => client.query(`SELECT 1 FROM ${table}`)), table).rejects.toThrow("permission denied");
        continue;
      }
      const { rows } = await forTenant(ctx, (client) => client.query<{ org_id: string }>(`SELECT DISTINCT org_id FROM ${table}`));
      // Only ever the attacker's own company, or nothing (a table it has no rows in).
      for (const row of rows) expect(row.org_id, table).toBe(attacker.orgId);
      if (table === "public.orders") expect(rows).toHaveLength(1); // it does have orders, so the check is real
    }
    // Even a lookup by the victim's exact ID and order number comes back empty.
    const { rows } = await forTenant(ctx, (client) =>
      client.query("SELECT * FROM orders WHERE org_id = $1 OR order_number = $2 OR order_id = $3", [
        victim.orgId, `SO-SECRET-${victim.tag}`, victim.markerOrderId,
      ]),
    );
    expectNoTraceOf(victim, rows, "lookup by the victim's IDs");
  });

  it("can't change or add the other company's rows without a WHERE clause either", async () => {
    const [attacker, victim] = pair();
    const ctx = contextOf(attacker);
    const before = await victimRowCount(victim);
    // An UPDATE with no WHERE touches the attacker's rows only.
    const updated = await forTenant(ctx, (client) => client.query("UPDATE customers SET city = city"), { readOnly: false });
    const own = await forTenant(ctx, (client) => client.query<{ n: number }>("SELECT count(*)::int AS n FROM customers"));
    expect(updated.rowCount).toBe(own.rows[0]!.n);
    // A row written with the victim's org_id is refused (WITH CHECK).
    await expect(
      forTenant(ctx, (client) => client.query("INSERT INTO categories (org_id, name) VALUES ($1, 'Planted')", [victim.orgId]), { readOnly: false }),
    ).rejects.toThrow("row-level security");
    // Setting the victim's company inside the transaction isn't open to tools
    // (they never send SQL); and a DELETE with no WHERE, rolled back, still
    // reaches only the attacker's rows.
    await expect(
      forTenant(ctx, async (client) => {
        await client.query("DELETE FROM order_items");
        throw new Error("roll back");
      }, { readOnly: false }),
    ).rejects.toThrow("roll back");
    expect(await victimRowCount(victim)).toBe(before);
  });

  it("can't switch to the other company: no tool for it, no forged choice, no forged token", async () => {
    const [attacker, victim] = pair();
    const { tools } = await attacker.rpc<{ tools: { name: string }[] }>("tools/list");
    for (const tool of tools) expect(tool.name).not.toMatch(/switch|select|set_active|change|use_company|tenant/i);

    // Naming the victim's company when connecting changes nothing: in one
    // company, the user is never asked, and lands in their own.
    expect((await signIn(attacker.email, victim.orgId)).orgId).toBe(attacker.orgId);
    // In two companies, the picker is shown, and a forged choice of the
    // victim's is refused before any token is issued.
    const second = await signUp(`Second${attacker.tag}`);
    await addMember(second.orgId, attacker.userId);
    await expect(signIn(attacker.email, victim.orgId)).rejects.toThrow();
    await env.DB.prepare(`DELETE FROM member WHERE organizationId = ? AND userId = ?`).bind(second.orgId, attacker.userId).run();

    // A token edited to name the victim's company fails its signature check.
    const [header, payload, signature] = attacker.token.split(".");
    const claims = JSON.parse(atob(payload!.replace(/-/g, "+").replace(/_/g, "/")));
    const forged = btoa(JSON.stringify({ ...claims, org: victim.orgId })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    expect(await statusFor(`${header}.${forged}.${signature}`)).toBe(401);
  });

  it("loses the other company on the next call once removed from it", async () => {
    const [attacker, victim] = pair();
    // Someone from the attacker's company is invited into the victim's, connects there, then is removed.
    const guest = await signUp(`Guest${attacker.tag}`);
    await addMember(victim.orgId, guest.userId);
    const inVictim = await signIn(guest.email, victim.orgId);
    const client = mcpClient((request) => exports.default.fetch(request), inVictim.token);
    const allowed = await client.call("list_orders", { customer: `Secret ${victim.tag}` });
    expect(allowed.structuredContent?.matching_orders).toBe(1); // a member really does see it

    await env.DB.prepare(`DELETE FROM member WHERE organizationId = ? AND userId = ?`).bind(victim.orgId, guest.userId).run();

    for (const method of ["tools/list", "tools/call", "resources/list", "prompts/list"]) {
      expect(await statusFor(inVictim.token, method), method).toBe(403);
    }
    expect((await refresh(inVictim)).ok).toBe(false);
    // Connecting again lands in their own company only.
    const again = await signIn(guest.email);
    expect(again.orgId).toBe(guest.orgId);
  });
});

/** How many orders and order lines the victim has across both databases, read as their owner. */
async function victimRowCount(victim: Company): Promise<number> {
  let total = 0;
  for (const client of [shared, retailerDb]) {
    const { rows } = await client.query<{ n: number }>(
      "SELECT (SELECT count(*) FROM orders WHERE org_id = $1)::int + (SELECT count(*) FROM order_items WHERE org_id = $1)::int AS n",
      [victim.orgId],
    );
    total += rows[0]!.n;
  }
  return total;
}
