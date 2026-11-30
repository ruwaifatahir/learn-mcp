import { exports } from "cloudflare:workers";
import { expect } from "vitest";

// The plumbing for talking to an MCP endpoint, shared by every test file.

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
 * A minimal MCP client over `fetch`. Most tests use the one below, pointed at
 * this Worker's /mcp; a test can point one at its own handler instead.
 */
export function mcpClient(fetch: Fetch) {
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

// The client most tests use: this Worker's own /mcp.
export const { rpc, rpcError, call, listenAck } = mcpClient((request) => exports.default.fetch(request));
