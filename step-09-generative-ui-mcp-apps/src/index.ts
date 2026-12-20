import { requireMcpAuth } from "@better-auth/mcp";
import { McpServer, type McpRequestContext } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { CONSENT_PAGE, SELECT_COMPANY_PAGE, SIGN_IN_PAGE, createAuth } from "./auth";
import { authPage } from "./pages";
import { resolveTenant, type TenantContext } from "./tenant";
import { registerTools } from "./tools";
import { registerWidgets } from "./widgets";

// The one path this Worker serves.
const MCP_ROUTE = "/mcp";

/**
 * Builds a brand-new MCP server. The handler calls this once for every
 * request, so nothing from one request can leak into another. The SDK calls
 * it without the Worker's `env`, so the tools read their bindings from the
 * `cloudflare:workers` import.
 *
 * `authInfo` is what the /mcp route below passed in after checking the token:
 * its `extra` is the tenant context (company, user, role, tier), resolved
 * once for this request by src/tenant.ts. Every tool (and any resource or
 * prompt added later) gets it from here, never from its own arguments.
 */
function createServer({ authInfo }: McpRequestContext): McpServer {
  // Only the /mcp route below calls this, and only after resolving the tenant.
  // If the context were ever missing, refuse rather than guess.
  const tenant = authInfo?.extra?.tenant as TenantContext | undefined;
  if (!tenant) throw new Error("No tenant context for this request.");
  const server = new McpServer({ name: "learn-mcp-step-09", version: "0.1.0" });
  registerTools(server, tenant);
  // The widgets (step 9): the ui:// pages the tools in src/orders.ts point to.
  registerWidgets(server);
  return server;
}

// Created once, when the Worker starts. We pass the factory, not a server:
// the handler calls createServer() for every request and keeps no session.
// The default legacy mode ("stateless") also serves older clients that still
// send the initialize handshake, without storing anything between requests.
const handler = createMcpHandler(createServer, { route: MCP_ROUTE });

export default {
  // An object with fetch, not the bare handler: the Workers build treats a function
  // default export as a WorkerEntrypoint class.
  // The parameter and return types are written out, not inferred: Env comes
  // from cloudflare.config.ts, which imports this file for its types, and
  // inferring them here would go round that loop.
  async fetch(request: Request, env: Env): Promise<Response> {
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
        // The one place a request's company is decided: the verified token's
        // `org` (picked when the user connected, see auth.ts), checked against
        // the member table now, with the current role (src/tenant.ts).
        const requestId = crypto.randomUUID();
        // The tier is read from Neon, which can be briefly unreachable: then
        // say so and refuse, rather than guess the company's database.
        const tenant = await resolveTenant(env.DB, claims, requestId).catch((error: unknown) => {
          console.error(JSON.stringify({ event: "tenant_unresolved", orgId: claims.org, userId: claims.sub, requestId, error: String(error) }));
          return null;
        });
        if (!tenant) {
          return Response.json(
            { error: "temporarily_unavailable", error_description: "Your company's data can't be reached just now. Try again in a moment." },
            { status: 503 },
          );
        }
        if ("refused" in tenant) {
          return Response.json({ error: "forbidden", error_description: tenant.refused }, { status: 403 });
        }

        // Hand the request to the MCP server. AuthInfo is the SDK's type: it
        // requires token, clientId and scopes, and `extra` carries the tenant.
        return handler.fetch(request, {
          authInfo: {
            token: request.headers.get("Authorization")?.replace(/^\S+ /, "") ?? "",
            clientId: String(claims.azp),
            scopes: String(claims.scope ?? "").split(" ").filter(Boolean),
            expiresAt: claims.exp,
            extra: { tenant },
          },
        });
      }, { resource })(request);
    }

    // The sign-in, company and consent pages Better Auth sends the browser to.
    if ([SIGN_IN_PAGE, SELECT_COMPANY_PAGE, CONSENT_PAGE].includes(url.pathname) && request.method === "GET") {
      return authPage(url.pathname);
    }

    // Everything else is Better Auth's: its endpoints under /api/auth (sign-in,
    // authorize, token, register, jwks), the discovery files under
    // /.well-known, and a 404 for any path it doesn't know.
    return createAuth(env).handler(request);
  },
} satisfies ExportedHandler<Env>;
