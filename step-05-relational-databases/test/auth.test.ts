import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAuth } from "../src/auth";
import { mcpClient, rpc, signUp, textOf } from "./mcp";

/** POSTs a tools/list to /mcp with the given Authorization header (or none). */
function listTools(authorization?: string): Promise<Response> {
  return exports.default.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": "tools/list",
        ...(authorization ? { Authorization: authorization } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    }),
  );
}

describe("/mcp requires a valid token", () => {
  it("answers 401 with the discovery link when there is no token", async () => {
    const response = await listTools();
    expect(response.status).toBe(401);
    // This header is how Claude and ChatGPT find where to sign the user in.
    expect(response.headers.get("WWW-Authenticate")).toContain(
      'resource_metadata="http://localhost:8787/.well-known/oauth-protected-resource/mcp"',
    );
  });

  it("answers 401 for a token it didn't sign", async () => {
    const fake = ["eyJhbGciOiJFZERTQSJ9", "eyJzdWIiOiJ4In0", "c2ln"].join(".");
    const response = await listTools(`Bearer ${fake}`);
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
  });

  it("serves a signed-in user", async () => {
    const result = await rpc<{ tools: { name: string }[] }>("tools/list");
    expect(result.tools.map((tool) => tool.name)).toContain("list_notes");
  });

  it("refuses a valid token once the user is no longer in the company", async () => {
    const user = await signUp("Leaver");
    const client = mcpClient((request) => exports.default.fetch(request), user.token);
    await client.rpc("tools/list"); // works while they are a member

    // The role is looked up on every request, so removal takes effect at once,
    // even though the token itself is still valid.
    await env.DB.prepare(`DELETE FROM member WHERE userId = ?`).bind(user.userId).run();
    const response = await listTools(`Bearer ${user.token}`);
    expect(response.status).toBe(403);
  });
});

/** Signs a new user up and returns an MCP client acting as them. */
async function clientFor(name: string) {
  const user = await signUp(name);
  return { ...user, ...mcpClient((request) => exports.default.fetch(request), user.token) };
}

describe("each user sees only their own notes", () => {
  it("doesn't let one user read, list or delete another user's note", async () => {
    const alice = await clientFor("Alice");
    const bob = await clientFor("Bob");
    const saved = await alice.call("create_note", { customer: "Karachi Foods", title: "Alice's note", body: "private" });
    const id = saved.structuredContent?.id as string;

    // Bob knows the id, but it isn't under his prefix, so it doesn't exist for him.
    expect((await bob.call("get_note", { id })).isError).toBe(true);
    const bobsList = await bob.call("list_notes", {});
    expect((bobsList.structuredContent?.notes as { id: string }[]).map((n) => n.id)).not.toContain(id);
    expect((await bob.call("delete_note", { id })).structuredContent?.deleted).toBe(false);

    // Alice still has it, untouched, and it is stored under her own prefix.
    expect((await alice.call("get_note", { id })).structuredContent?.body).toBe("private");
    expect(await env.NOTES.get(`org:${alice.orgId}:user:${alice.userId}:note:${id}`)).not.toBeNull();
  });
});

describe("list_company_members is for admins only", () => {
  it("lists the company for an admin", async () => {
    const admin = await clientFor("Ada");
    const result = await admin.call("list_company_members", {});
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent?.members).toEqual([expect.objectContaining({ name: "Ada", role: "admin" })]);
  });

  it("refuses a member with a clear 403-style error", async () => {
    const user = await clientFor("Mo");
    // Make them a plain member. The role is read on every request, so this
    // applies to their next call with the same token.
    await env.DB.prepare(`UPDATE member SET role = 'member' WHERE userId = ?`).bind(user.userId).run();
    const result = await user.call("list_company_members", {});
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Forbidden (403)");
    expect(result.structuredContent).toBeUndefined(); // no member data leaks
  });
});

describe("Better Auth's own session JWT can't be used on /mcp", () => {
  it("refuses it, although it is signed with the same keys", async () => {
    const origin = { Origin: "http://localhost:8787" };
    const signUpResponse = await exports.default.fetch(
      new Request("http://localhost:8787/api/auth/sign-up/email", {
        method: "POST",
        headers: { ...origin, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Sam", email: `sam-${crypto.randomUUID()}@example.com`, password: "password1234" }),
      }),
    );
    const cookie = signUpResponse.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const session = await exports.default.fetch(
      new Request("http://localhost:8787/api/auth/get-session", { headers: { ...origin, Cookie: cookie } }),
    );
    const sessionJwt = session.headers.get("set-auth-jwt");
    expect(sessionJwt).toBeTruthy();
    // It isn't for /mcp (wrong audience) and names no app (no azp).
    expect((await listTools(`Bearer ${sessionJwt}`)).status).toBe(401);
  });
});

// Client ID Metadata Documents: the client_id is a URL Better Auth fetches.
// Each test fakes that one URL with a spy on fetch, and uses its own URL, so
// the plugin's cache (kept between requests) doesn't carry over. The URLs use
// ChatGPT's allowed /oauth/<id>/client.json form, so the allowlist lets them through.
describe("client metadata documents", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const REDIRECT = "https://chatgpt.com/connector/oauth/callback";
  /** Starts sign-in for the client whose metadata document is at `clientId`. */
  const authorize = (clientId: string) =>
    exports.default.fetch(
      new Request(
        "http://localhost:8787/api/auth/oauth2/authorize?" +
          new URLSearchParams({
            response_type: "code", client_id: clientId, redirect_uri: REDIRECT, scope: "openid", state: "s",
            code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", code_challenge_method: "S256",
            resource: "http://localhost:8787/mcp",
          }),
        { redirect: "manual" },
      ),
    );
  const document = (clientId: string, headers: Record<string, string> = {}) =>
    Response.json(
      { client_id: clientId, client_name: "Test app", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" },
      { headers },
    );
  /**
   * Answers fetches of `clientId` with the given responses in turn, and records
   * each request. Each response is made inside the fetch: Workers don't let a
   * request read a body created outside it.
   */
  function serve(clientId: string, ...responses: (() => Response)[]) {
    const requests: RequestInit[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      expect(String(input)).toBe(clientId); // nothing else is ever fetched (a redirect is never followed)
      requests.push(init ?? {});
      return responses.shift()!();
    });
    return requests;
  }
  const goesToSignIn = (response: Response) => new URL(response.headers.get("Location") ?? "", "http://x").pathname === "/sign-in";

  it.each([
    ["an unknown app", "https://evil.example/client.json"],
    ["a look-alike of ChatGPT's address", "https://chatgpt.com.evil.example/oauth/client.json"],
    ["another path on an allowed site", "https://claude.ai/some/other/document"],
  ])("refuses %s without fetching anything", async (_label, clientId) => {
    const requests = serve(clientId, () => document(clientId));
    const response = await authorize(clientId);
    expect(goesToSignIn(response)).toBe(false);
    expect(requests).toHaveLength(0);
  });

  it("accepts a document served with 200", async () => {
    const clientId = "https://chatgpt.com/oauth/test-ok/client.json";
    serve(clientId, () => document(clientId));
    expect(goesToSignIn(await authorize(clientId))).toBe(true);
  });

  it.each([301, 302, 303, 307, 308])("refuses a %i redirect and doesn't follow it", async (status) => {
    const clientId = `https://chatgpt.com/oauth/test-${status}/client.json`;
    const requests = serve(clientId, () => new Response(null, { status, headers: { Location: "https://evil.example/client.json" } }));
    const response = await authorize(clientId);
    expect(goesToSignIn(response)).toBe(false);
    expect(response.headers.get("Location") ?? (await response.text())).toContain("invalid_client");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.redirect).toBe("manual");
  });

  it("lets 304 Not Modified through when the plugin revalidates its cached copy", async () => {
    const clientId = "https://chatgpt.com/oauth/test-304/client.json";
    // The first answer may be cached but must be checked again next time.
    const requests = serve(
      clientId,
      () => document(clientId, { ETag: '"v1"', "Cache-Control": "no-cache" }),
      () => new Response(null, { status: 304 }),
    );
    expect(goesToSignIn(await authorize(clientId))).toBe(true);
    expect(goesToSignIn(await authorize(clientId))).toBe(true);
    expect(requests).toHaveLength(2);
    expect(new Headers(requests[1]?.headers).get("If-None-Match")).toBe('"v1"');
  });
});

describe("two people in the same company", () => {
  it("each see only their own notes, and a refreshed token carries the current company", async () => {
    const admin = await clientFor("Ada");
    const staff = await signUp("Sam");

    // Move Sam from their personal company into Ada's, as a plain member.
    await env.DB.prepare(`DELETE FROM member WHERE userId = ?`).bind(staff.userId).run();
    await env.DB.prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)`)
      .bind(crypto.randomUUID(), admin.orgId, staff.userId, new Date().toISOString())
      .run();

    // Sam's old token is for the company they left, so it is refused at once.
    expect((await listTools(`Bearer ${staff.token}`)).status).toBe(403);

    // Refreshing gives a token for the company Sam is in now (read from the
    // member table when the token is issued, see auth.ts).
    const refreshed = await exports.default.fetch(
      new Request("http://localhost:8787/api/auth/oauth2/token", {
        method: "POST",
        headers: { Origin: "http://localhost:8787", "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: staff.refreshToken,
          client_id: staff.clientId,
          resource: "http://localhost:8787/mcp",
        }),
      }),
    );
    const { access_token } = (await refreshed.json()) as { access_token: string };
    expect(JSON.parse(atob(access_token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))).org).toBe(admin.orgId);
    const sam = mcpClient((request) => exports.default.fetch(request), access_token);

    // Same company, but notes are per user: Sam can't see Ada's note.
    const saved = await admin.call("create_note", { customer: "Karachi Foods", title: "Ada's note", body: "private" });
    const id = saved.structuredContent?.id as string;
    expect((await sam.call("get_note", { id })).isError).toBe(true);
    expect((await sam.call("list_notes", {})).structuredContent?.notes).toEqual([]);

    // Ada, the admin, sees both people; Sam, a member, is refused the list.
    const members = (await admin.call("list_company_members", {})).structuredContent?.members as { role: string }[];
    expect(members.map((m) => m.role).sort()).toEqual(["admin", "member"]);
    expect((await sam.call("list_company_members", {})).isError).toBe(true);
  });
});

describe("the auth secret", () => {
  it.each([
    ["missing", ""],
    ["too short", "short-secret"],
  ])("refuses to start when it is %s, instead of using Better Auth's public default", (_label, secret) => {
    expect(() => createAuth({ ...env, BETTER_AUTH_SECRET: secret })).toThrow("BETTER_AUTH_SECRET");
  });
});
