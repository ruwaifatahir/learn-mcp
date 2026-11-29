import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { registerTools } from "./tools";

// The one path this Worker serves.
const MCP_ROUTE = "/mcp";

/**
 * Builds a brand-new MCP server. The handler calls this once for every
 * request, so nothing from one request can leak into another. The SDK calls
 * it without the Worker's `env`, so the KV binding comes from the
 * `cloudflare:workers` import and is passed to the tools.
 */
function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-02", version: "0.1.0" });
  registerTools(server, env.NOTES);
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
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname !== MCP_ROUTE) {
      return new Response(`Not found. The MCP endpoint is ${MCP_ROUTE}.`, { status: 404 });
    }
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
