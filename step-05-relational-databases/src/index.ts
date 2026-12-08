import { requireMcpAuth } from "@better-auth/mcp";
import { McpServer, type McpRequestContext } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { CONSENT_PAGE, SIGN_IN_PAGE, createAuth, type Caller } from "./auth";
import { authPage } from "./pages";
import { registerPrompts } from "./prompts";
import { registerNoteResources } from "./resources";
import { registerTools } from "./tools";

// The one path this Worker serves.
const MCP_ROUTE = "/mcp";

/**
 * Builds a brand-new MCP server. The handler calls this once for every
 * request, so nothing from one request can leak into another. The SDK calls
 * it without the Worker's `env`, so the KV binding comes from the
 * `cloudflare:workers` import and is passed to the tools and resources.
 *
 * `authInfo` is what the /mcp route below passed in after checking the token:
 * its `extra` is the caller (user, company and current role). Tools get it
 * from here, never from their own arguments.
 */
function createServer({ authInfo }: McpRequestContext): McpServer {
  // Only the /mcp route below calls this, and only after checking the token.
  // If the caller were ever missing, refuse rather than guess.
  const caller = authInfo?.extra as Caller | undefined;
  if (!caller) throw new Error("No signed-in caller for this request.");
  // Every note key starts with this, so each user reaches only their own notes
  // (see notes.ts). Built only here, and only from the verified caller.
  const notesPrefix = `org:${caller.orgId}:user:${caller.userId}:note:`;
  const server = new McpServer({ name: "learn-mcp-step-05", version: "0.1.0" });
  // When a tool saves or deletes a note, tell clients the resource list
  // changed. `handler` is defined below, but this only runs per request,
  // after it exists.
  //
  // Delivery is limited. notify only reaches clients holding a
  // subscriptions/listen stream on this same handler, whose event bus lives
  // in one isolate's memory. And on Workers a request can't write to another
  // request's stream, so a stream opened by a separate request doesn't get
  // it (the write fails and is logged). Reliable delivery needs one place
  // that holds the streams, such as a Durable Object. That is fine
  // for now: the notification is only a hint to re-list, and resources/list
  // is always the real answer.
  registerTools(server, env.NOTES, notesPrefix, caller, () => handler.notify.resourcesChanged());
  registerNoteResources(server, env.NOTES, notesPrefix);
  registerPrompts(server);
  return server;
}

// Created once, when the Worker starts. We pass the factory, not a server:
// the handler calls createServer() for every request and keeps no session.
// The default legacy mode ("stateless") also serves older clients that still
// send the initialize handshake, without storing anything between requests.
const handler = createMcpHandler(createServer, { route: MCP_ROUTE });

export default {
  // An object with fetch, not the bare handler: Wrangler treats a function
  // default export as a WorkerEntrypoint class.
  async fetch(request, env) {
    const url = new URL(request.url);
    // Only the paths this file owns are checked here; everything else goes to
    // Better Auth at the bottom (the way Cloudflare's MCP auth example routes).

    // /mcp needs a valid access token. requireMcpAuth checks its signature,
    // issuer, expiry and audience (it must be for this /mcp, not another
    // server). Without a valid one it answers 401 with a WWW-Authenticate
    // header pointing to /.well-known/oauth-protected-resource/mcp, which is
    // where Claude and ChatGPT start signing the user in.
    if (url.pathname === MCP_ROUTE) {
      const resource = new URL(MCP_ROUTE, env.BETTER_AUTH_URL).toString();
      return requireMcpAuth(createAuth(env), async (request, claims) => {
        // Who and which company: from the verified token (`org` is added in
        // auth.ts). A missing claim becomes "undefined", which matches no
        // member row below, so it is refused like any non-member.
        const userId = String(claims.sub);
        const orgId = String(claims.org);

        // Their role, looked up now, on every request, so removing someone or
        // changing their role takes effect on their next call.
        const member = await env.DB.prepare(`SELECT role FROM member WHERE userId = ? AND organizationId = ?`)
          .bind(userId, orgId)
          .first<{ role: string }>();
        if (!member) {
          return Response.json(
            { error: "forbidden", error_description: "You are no longer a member of this company. Reconnect to sign in again." },
            { status: 403 },
          );
        }

        // Hand the request to the MCP server. AuthInfo is the SDK's type: it
        // requires token, clientId and scopes, and `extra` carries our caller.
        const caller: Caller = { userId, orgId, role: member.role };
        return handler.fetch(request, {
          authInfo: {
            token: request.headers.get("Authorization")?.replace(/^\S+ /, "") ?? "",
            clientId: String(claims.azp),
            scopes: String(claims.scope ?? "").split(" ").filter(Boolean),
            expiresAt: claims.exp,
            extra: caller,
          },
        });
      }, { resource })(request);
    }

    // The sign-in and consent pages Better Auth sends the browser to.
    if ([SIGN_IN_PAGE, CONSENT_PAGE].includes(url.pathname) && request.method === "GET") {
      return authPage(url.pathname);
    }

    // Everything else is Better Auth's: its endpoints under /api/auth (sign-in,
    // authorize, token, register, jwks), the discovery files under
    // /.well-known, and a 404 for any path it doesn't know.
    return createAuth(env).handler(request);
  },
} satisfies ExportedHandler<Env>;
