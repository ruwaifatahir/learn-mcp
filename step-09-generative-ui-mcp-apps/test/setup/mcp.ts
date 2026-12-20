import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { expect } from "vitest";

// The plumbing for talking to an MCP endpoint, shared by every test file.

// Each test file gets its own empty D1 database, so create the auth tables first.
await applyD1Migrations(env.DB, (env as unknown as { TEST_MIGRATIONS: D1Migration[] }).TEST_MIGRATIONS);

const BASE = "http://localhost:8787";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";

/** Every test user's password. */
const PASSWORD = "password1234";

/**
 * Signs a new user up and connects like Claude does. Returns the tokens, the
 * client they belong to, the user's email, and the user's ID and company ID
 * (read from the access token).
 */
export function signUp(name: string) {
  return connect({ name });
}

/**
 * Connects an existing user again, as a new connection from Claude. If they
 * are in more than one company, the company page asks which one, and
 * `company` is the one this test picks there.
 */
export function signIn(email: string, company?: string) {
  return connect({ email, company });
}

/**
 * Connects like Claude does, all through this Worker:
 *   1. registers a client (DCR),
 *   2. starts sign-in at /authorize, which sends the browser to /sign-in,
 *   3. signs up or in there, which moves on to /consent, or first to
 *      /select-company for someone in more than one company,
 *   4. clicks Allow, which sends a code back to the client,
 *   5. swaps the code (with the PKCE verifier) for tokens.
 */
async function connect(who: { name: string } | { email: string; company?: string | undefined }) {
  // Cookies Better Auth sets (the session), sent back on the next calls like a browser would.
  let cookie = "";
  async function send(path: string, init: RequestInit = {}) {
    const headers = { Origin: BASE, Cookie: cookie, ...init.headers };
    const response = await exports.default.fetch(new Request(BASE + path, { redirect: "manual", ...init, headers }));
    for (const setCookie of response.headers.getSetCookie()) {
      const pair = setCookie.split(";")[0]!;
      const cookieName = pair.split("=")[0]!;
      const others = cookie.split("; ").filter((c) => c && !c.startsWith(cookieName + "="));
      cookie = [...others, pair].join("; ");
    }
    return response;
  }
  async function postJson(path: string, body: object) {
    const response = await send(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return (await response.json()) as Record<string, any>; // any: untyped JSON from Better Auth
  }
  // The pages hand Better Auth the signed query from their own URL as oauth_query.
  const queryOf = (url: string) => new URL(url, BASE).search.slice(1);
  const base64url = (bytes: ArrayBuffer | Uint8Array) =>
    btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

  // 1. Register.
  const client = await postJson("/api/auth/oauth2/register", {
    client_name: "Test client",
    redirect_uris: [REDIRECT],
    token_endpoint_auth_method: "none",
  });
  const clientId = client.client_id as string;

  // 2. Start sign-in, with PKCE.
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const authorize = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    scope: "openid profile offline_access",
    state: "test",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: BASE + "/mcp",
  });
  const signInUrl = (await send("/api/auth/oauth2/authorize?" + authorize)).headers.get("Location")!;

  // 3. Sign up or in.
  const email = "name" in who ? `${who.name.toLowerCase()}-${crypto.randomUUID()}@example.com` : who.email;
  let next =
    "name" in who
      ? await postJson("/api/auth/sign-up/email", { name: who.name, email, password: PASSWORD, oauth_query: queryOf(signInUrl) })
      : await postJson("/api/auth/sign-in/email", { email, password: PASSWORD, oauth_query: queryOf(signInUrl) });

  // In more than one company: choose one, as the company page does.
  const askedForCompany = new URL(next.url, BASE).pathname === "/select-company";
  if (askedForCompany) {
    if (!("company" in who) || !who.company) throw new Error(`${email} was asked to choose a company, and the test named none.`);
    await postJson("/api/auth/organization/set-active", { organizationId: who.company });
    next = await postJson("/api/auth/oauth2/continue", { postLogin: true, oauth_query: queryOf(next.url) });
  }

  // 4. Allow.
  const toClient = await postJson("/api/auth/oauth2/consent", { accept: true, oauth_query: queryOf(next.url) });
  const code = new URL(toClient.url).searchParams.get("code")!;

  // 5. Swap the code for tokens.
  const tokenResponse = await send("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      client_id: clientId,
      code_verifier: verifier,
      resource: BASE + "/mcp",
    }),
  });
  const tokens = (await tokenResponse.json()) as { access_token: string; refresh_token: string };
  const claims = claimsOf(tokens.access_token);
  return {
    token: tokens.access_token, refreshToken: tokens.refresh_token, clientId, email,
    userId: claims.sub, orgId: claims.org, askedForCompany,
  };
}

/** The claims of an access token (not verified: the Worker does that). */
export function claimsOf(token: string): { sub: string; org: string } {
  return JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")));
}

/** Swaps a refresh token for a new access token, as Claude does when one expires. */
export function refresh(user: { refreshToken: string; clientId: string }): Promise<Response> {
  return exports.default.fetch(
    new Request(BASE + "/api/auth/oauth2/token", {
      method: "POST",
      headers: { Origin: BASE, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: user.refreshToken,
        client_id: user.clientId,
        resource: BASE + "/mcp",
      }),
    }),
  );
}

export type ToolResult = {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
};

export type RpcError = { code: number; message: string; data?: unknown };

type Fetch = (request: Request) => Promise<Response>;

export function textOf(result: ToolResult): string {
  return result.content[0]?.text ?? "";
}

/**
 * A minimal MCP client over `fetch`, sending `token` as the bearer token when
 * given. Most tests use the one below, pointed at this Worker's /mcp; a test
 * can point one at its own handler instead.
 */
export function mcpClient(fetch: Fetch, token?: string) {
  let nextRequestId = 1;

  /**
   * POSTs one JSON-RPC request. Every 2026-07-28 request is self-contained:
   * the protocol version and the client's capabilities travel in _meta, and
   * the method in a header. `name` goes in the Mcp-Name header, which the
   * spec requires for tools/call and prompts/get (the name) and
   * resources/read (the URI).
   */
  function post(method: string, params: Record<string, unknown>, name?: string): Promise<Response> {
    return fetch(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          // Real clients always send Host; the handler checks it (DNS rebinding guard).
          Host: "localhost",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": method,
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(name ? { "Mcp-Name": name } : {}),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: nextRequestId++,
          method,
          params: {
            ...params,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      }),
    );
  }

  /** Sends one request and returns the JSON-RPC reply (result or error). */
  async function send(method: string, params: Record<string, unknown>, name?: string): Promise<{ result?: unknown; error?: RpcError }> {
    const response = await post(method, params, name);
    expect(response.status).toBe(200);
    // The handler may answer with plain JSON or a one-event SSE stream.
    return JSON.parse(firstMessage(await response.text(), response)) as { result?: unknown; error?: RpcError };
  }

  /** Sends one request and returns its result. */
  async function rpc<T>(method: string, params: Record<string, unknown> = {}, name?: string): Promise<T> {
    const reply = await send(method, params, name);
    expect(reply.error, `${method} failed: ${JSON.stringify(reply.error)}`).toBeUndefined();
    return reply.result as T;
  }

  /** Sends one request that should fail, and returns its JSON-RPC error. */
  async function rpcError(method: string, params: Record<string, unknown> = {}, name?: string): Promise<RpcError> {
    const reply = await send(method, params, name);
    expect(reply.error, `${method} should have failed`).toBeDefined();
    return reply.error as RpcError;
  }

  function call(tool: string, args: Record<string, unknown>): Promise<ToolResult> {
    return rpc<ToolResult>("tools/call", { name: tool, arguments: args }, tool);
  }

  /**
   * Opens a subscriptions/listen stream, reads the server's acknowledgement
   * (the notifications it agreed to send) and closes the stream again.
   */
  async function listenAck(notifications: Record<string, unknown>): Promise<Record<string, unknown>> {
    const response = await post("subscriptions/listen", { notifications });
    expect(response.status).toBe(200);
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let text = "";
    try {
      while (!text.includes("\n\n")) {
        const { value, done } = await reader.read();
        if (done) break;
        text += value;
      }
    } finally {
      await reader.cancel();
    }
    const ack = JSON.parse(firstMessage(text, response)) as { method: string; params: { notifications: Record<string, unknown> } };
    expect(ack.method).toBe("notifications/subscriptions/acknowledged");
    return ack.params.notifications;
  }

  return { rpc, rpcError, call, listenAck };
}

/** The JSON of the first message in a response body, whether plain JSON or SSE. */
function firstMessage(body: string, response: Response): string {
  if (!response.headers.get("Content-Type")?.includes("text/event-stream")) return body;
  const data = body.split("\n").find((line) => line.startsWith("data: "));
  if (!data) throw new Error(`No data line in SSE response: ${body}`);
  return data.slice("data: ".length);
}

// The client most tests use: this Worker's own /mcp, signed in as a new user.
export const testUser = await signUp("Tester");
export const { rpc, rpcError, call, listenAck } = mcpClient((request) => exports.default.fetch(request), testUser.token);

/**
 * One call of every tool that reads business data, with arguments that reach
 * every query it can run (every question, every grouping, list_orders with
 * and without filters and a cursor). The data matrix (test/mcp/matrix.test.ts)
 * and the query check (test/mcp/queries.test.ts) both call each of these.
 */
export const READ_CALLS: [tool: string, args: Record<string, unknown>][] = [
  ["describe_schema", {}],
  ...[
    "monthly_revenue", "top_products", "top_customers", "revenue_by_category", "revenue_by_city",
    "average_order_value", "recent_orders", "inactive_customers", "price_changes", "slowest_products",
  ].map((question): [string, Record<string, unknown>] => ["answer_business_question", { question }]),
  ...["total_revenue", "revenue_by_category", "customers", "products"].map(
    (question): [string, Record<string, unknown>] => ["compare_designs", { question }],
  ),
  ["list_orders", {}],
  ["list_orders", { customer: "e", product: "a", date_from: "2026-01-01", date_to: "2026-11-30", limit: 5 }],
  // A cursor list_orders could have given out: orders before 2026-11-01, order_id 400.
  ["list_orders", { cursor: btoa(JSON.stringify({ d: "2026-11-01", id: 400 })).replace(/=+$/, "") }],
  ["get_sales_summary", { group_by: "month" }],
  ["get_sales_summary", { group_by: "product", date_from: "2026-06-01" }],
  ["get_sales_summary", { group_by: "customer", limit: 3 }],
  // Search by meaning (step 8): an answered question, one the policies don't
  // cover, and a product search.
  ["search_sales_policy", { question: "How much discount can a salesperson give without asking anyone?" }],
  ["search_sales_policy", { question: "What is the wifi password in the office?" }],
  ["find_products", { description: "milk that keeps without a fridge" }],
  // The order form (step 9): its lists, empty and prefilled (one product that doesn't exist).
  ["open_order_form", {}],
  ["open_order_form", { customer: "Chai Corner", items: [{ product: "Butter 200g", quantity: 2 }, { product: "Not A Product" }] }],
];
