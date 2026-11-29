import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once, when the Worker starts. We pass the factory, not a server:
// the handler calls createServer() for every request and keeps no session.
// The default legacy mode ("stateless") also serves older clients that still
// send the initialize handshake, without storing anything between requests.
const handler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  // An object with fetch, not the bare handler: Wrangler treats a function
  // default export as a WorkerEntrypoint class.
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname !== "/mcp") {
      return new Response("Not found. The MCP endpoint is /mcp.", { status: 404 });
    }
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
