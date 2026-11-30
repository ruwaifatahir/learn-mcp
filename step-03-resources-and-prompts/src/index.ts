import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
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
 */
function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-03", version: "0.1.0" });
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
  registerTools(server, env.NOTES, () => handler.notify.resourcesChanged());
  registerNoteResources(server, env.NOTES);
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
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname !== MCP_ROUTE) {
      return new Response(`Not found. The MCP endpoint is ${MCP_ROUTE}.`, { status: 404 });
    }
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
