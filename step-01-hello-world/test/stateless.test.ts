import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// Every 2026-07-28 request is self-contained: the protocol version and the
// client's capabilities travel in _meta, and the method in a header.
function toolCall(id: number, name: string): Request {
  return new Request("http://localhost/mcp", {
    method: "POST",
    headers: {
      // Real clients always send Host; the handler checks it (DNS rebinding guard).
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/call",
      "Mcp-Name": "greet",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: "greet",
        arguments: { name },
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
}

type GreetResponse = {
  id: number;
  result: {
    content: { type: string; text: string }[];
    structuredContent: { greeting: string };
  };
};

// The handler may answer with plain JSON or a one-event SSE stream.
async function readJsonRpc(response: Response): Promise<GreetResponse> {
  const body = await response.text();
  if (response.headers.get("Content-Type")?.includes("text/event-stream")) {
    const data = body.split("\n").find((line) => line.startsWith("data: "));
    if (!data) throw new Error(`No data line in SSE response: ${body}`);
    return JSON.parse(data.slice("data: ".length)) as GreetResponse;
  }
  return JSON.parse(body) as GreetResponse;
}

describe("stateless /mcp", () => {
  it("answers 20 concurrent greet calls, each with its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Person-${i + 1}`);

    // Fire all 20 at once, so they overlap inside the same Worker isolate.
    const responses = await Promise.all(
      names.map((name, i) => exports.default.fetch(toolCall(i + 1, name))),
    );

    for (const [i, response] of responses.entries()) {
      expect(response.status).toBe(200);
      const message = await readJsonRpc(response);
      const name = names[i];

      // Matched by JSON-RPC id, and the greeting must name this caller only.
      expect(message.id).toBe(i + 1);
      expect(message.result.structuredContent.greeting).toBe(
        `Hello, ${name}! Welcome to Stockroom's MCP server.`,
      );
      expect(message.result.content[0]?.text).toContain(name);
      for (const other of names) {
        if (other !== name) {
          // "Person-1" is a prefix of "Person-10", so match whole words.
          expect(message.result.content[0]?.text).not.toMatch(new RegExp(`\\b${other}\\b`));
        }
      }
    }
  });
});
