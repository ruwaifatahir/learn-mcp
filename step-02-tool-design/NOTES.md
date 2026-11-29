**Live MCP URL:** https://learn-mcp-step-02.hausofagents.workers.dev/mcp

# Step 02 notes

The step 01 server with its demo tools replaced by four account-notes tools: `list_notes`, `get_note`, `create_note` and `delete_note`. Notes are stored in Workers KV (bound as `NOTES`), not in the Worker's memory.

## Done when

Stockroom's customers' sales reps can log, find, read and delete account notes ("called Ali at Karachi Foods, wants a price list on Friday") just by asking Claude or ChatGPT, and the right thing happens every time.

## Files

- `src/index.ts`: the Worker entry. It creates the MCP handler once, and `createServer()` builds a new `McpServer` for every request and passes it the `NOTES` namespace. Paths other than `/mcp` return 404.
- `src/notes.ts`: the note's shape and the four KV functions (`createNote`, `getNote`, `deleteNote`, `listNotes`).
- `src/tools.ts`: the four tools, with their schemas, annotations and error messages, plus `guard`, which turns a KV failure into a recoverable tool error.
- `test/tools.test.ts`: a full round trip, paging, input errors, KV failures, annotations and 20 concurrent calls.

## What I learnt

_Draft: rewrite in your own words._

- The model picks a tool from its name, description and schema alone.
- Tight schemas with fix-it error messages let the model correct itself.
- Annotations drive the client's permission prompts; they are not security.
- A recoverable failure is a tool error (`isError: true`) that says what to do next.
- Worker memory is lost between calls; KV is shared but can lag up to a minute.

## Run locally

Run these from inside `step-02-tool-design/`:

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
npx wrangler login                                        # once, with the bootcamp-only Cloudflare account
npx wrangler kv namespace create learn-mcp-step-02-notes  # once; put the id in wrangler.jsonc
npm run deploy                                            # wrangler deploy
```

## Connect

- **Claude (claude.ai):** **Plugins → Add → Add custom connector**, then fill the form.
- **ChatGPT:** **Plugins → Add → Add custom MCP server**, then fill the form.

Screenshots: `claude-1.png` to `claude-4.png` and `chatgpt-1.png` to `chatgpt-4.png` show each client picking the right tool for five everyday prompts.
