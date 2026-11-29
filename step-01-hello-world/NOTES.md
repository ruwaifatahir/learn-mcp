**Live MCP URL:** https://learn-mcp-step-01.hausofagents.workers.dev/mcp

# Step 01 notes

A minimal, stateless remote MCP server on Cloudflare Workers with two tools: `greet` (a required `name`) and `get_time` (an optional IANA `timezone`, UTC by default).

## Done when

Stockroom can verify that customers can reach our deployed MCP server from both Claude and ChatGPT by successfully calling `greet` and `get_time`.

## Files

- `src/index.ts`: the Worker entry. It creates the MCP handler once, at module level, and passes it the `createServer` factory. Paths other than `/mcp` return 404.
- `src/server.ts`: `createServer()` builds a new `McpServer` for every request.
- `src/tools.ts`: the `greet` and `get_time` tools, with their schemas, annotations and error handling.
- `test/stateless.test.ts`: sends 20 concurrent `greet` calls and checks that each reply has its own name.

## What I learnt

- Difference between host and client. Each mcp server gets its own client.
- Why MCP is stateless now. No handshakes, no sessions each request carries its version and capabilities in \_meta. 
- The handler is created once and MCP object is made for every request. This avoids sharing request-specific state.
- How to use MCP inspector.
- MCP over http has one URL, and every message to it is POST.
- The server replies with either JSON or SSE stream. If you send notification before sending the response it automatically sends the SSE stream to client.
- If the client closes the SSE stream before completion, the server treats the request as cancelled and should stop its work.
- What `tools/list` and `tools/call` are.
- What is Protocol error and Tool error.

## Run locally

Run these from inside `step-01-hello-world/`:

```bash
npm install
npm run dev          # serves http://localhost:8787/mcp
```

In a second terminal, open the MCP Inspector against that server only:

```bash
npx @modelcontextprotocol/inspector --web --transport http --server-url http://localhost:8787/mcp --protocol-era modern
```

Click **Connect**, open **Tools**, and run each tool.

## Test

```bash
npm run typecheck    # wrangler types && tsc (type-check only)
npm test             # Vitest inside the Workers runtime
```

## Deploy

```bash
npx wrangler login   # once, in the browser, with the bootcamp-only Cloudflare account
npm run deploy       # wrangler deploy
```

## Connect

- **Claude (claude.ai):** **Plugins → Add → Add custom connector**, then fill the form.
- **ChatGPT:** **Plugins → Add → Add custom MCP server**, then fill the form.

Screenshots: `claude.png` and `chatgpt.png` show both tools being called.
