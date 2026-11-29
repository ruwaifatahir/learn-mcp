import { McpServer } from "@modelcontextprotocol/server";
import { registerTools } from "./tools";

/**
 * Builds a brand-new MCP server. The handler in index.ts calls this once for
 * every request, so nothing from one request can leak into another.
 */
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "0.1.0",
  });

  registerTools(server);

  return server;
}
