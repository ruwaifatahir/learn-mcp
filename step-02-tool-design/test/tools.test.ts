import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NoteId } from "../src/notes";

// Some tests make KV fail with vi.spyOn(env.NOTES, ...); undo that after each.
afterEach(() => {
  vi.restoreAllMocks();
});

describe("notes tools", () => {
  it("creates, lists, reads and deletes a note", async () => {
    const created = await call("create_note", {
      customer: "Karachi Foods",
      kind: "call",
      title: "Wants a price list on Friday",
      body: "Called Ali. He wants the updated price list by Friday.",
    });
    expect(created.isError).toBeFalsy();
    const id = created.structuredContent?.id as string;
    expect(NoteId.safeParse(id).success).toBe(true);

    const listed = await call("list_notes", {});
    const notes = listed.structuredContent?.notes as { id: string; body?: string }[];
    expect(notes.map((n) => n.id)).toContain(id);
    expect(notes[0]?.body).toBeUndefined(); // summaries only

    const read = await call("get_note", { id });
    expect(read.structuredContent?.body).toBe("Called Ali. He wants the updated price list by Friday.");

    const deleted = await call("delete_note", { id });
    expect(deleted.structuredContent).toEqual({ id, deleted: true });

    // Reading it again is a recoverable error pointing to list_notes.
    const gone = await call("get_note", { id });
    expect(gone.isError).toBe(true);
    expect(textOf(gone)).toContain("list_notes");

    // Deleting it again succeeds (delete_note is idempotent) and says so.
    const again = await call("delete_note", { id });
    expect(again.isError).toBeFalsy();
    expect(again.structuredContent).toEqual({ id, deleted: false });
  });

  it("trims spaces from text fields", async () => {
    const created = await call("create_note", { customer: "  Karachi Foods  ", title: " Price list ", body: " Friday " });
    expect(created.structuredContent).toMatchObject({ customer: "Karachi Foods", title: "Price list", body: "Friday" });
  });

  it("lists the newest note first", async () => {
    const first = await call("create_note", { customer: "A", title: "First", body: "one" });
    // Ids order by millisecond; two notes made in the same one could list
    // either way round, so make sure the second is a little later.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await call("create_note", { customer: "B", title: "Second", body: "two" });
    const notes = (await call("list_notes", { limit: 2 })).structuredContent?.notes as { id: string }[];
    expect(notes.map((n) => n.id)).toEqual([second.structuredContent?.id, first.structuredContent?.id]);
  });

  it("pages through every note with real cursors", async () => {
    const made = await Promise.all(
      [1, 2, 3].map((i) => call("create_note", { customer: `Paging-${i}`, title: "t", body: "b" })),
    );

    // Page one note at a time until there is no cursor left.
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await call("list_notes", cursor ? { limit: 1, cursor } : { limit: 1 });
      seen.push(...(page.structuredContent?.notes as { id: string }[]).map((n) => n.id));
      cursor = page.structuredContent?.nextCursor as string | undefined;
      // The text tells the model to keep paging exactly when there is more.
      expect(textOf(page).includes("More notes exist")).toBe(cursor !== undefined);
    } while (cursor);

    expect(seen).toEqual(expect.arrayContaining(made.map((r) => r.structuredContent?.id)));
    expect(new Set(seen).size).toBe(seen.length); // no note twice
  });
});

describe("errors the model can act on", () => {
  // The tools log the real error on a KV failure; keep that out of the test output.
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  // Each invalid input comes back as an isError result (never a thrown
  // error), naming the field and saying how to fix it.
  it.each([
    ["an empty customer", "create_note", { customer: "  ", title: "x", body: "y" }, "customer can't be empty"],
    ["a missing title", "create_note", { customer: "A", body: "y" }, "title is required"],
    ["a body that is too long", "create_note", { customer: "A", title: "x", body: "y".repeat(4001) }, "split it into two notes"],
    ["an unknown kind", "create_note", { customer: "A", kind: "visit", title: "x", body: "y" }, 'Use "other" if none fits'],
    ["a title passed as the id", "get_note", { id: "Wants a price list" }, "call list_notes to find the right one"],
    ["a limit over 50", "list_notes", { limit: 500 }, "page through them with nextCursor"],
  ])("explains %s", async (_label, tool, args, hint) => {
    const result = await call(tool, args);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(hint);
  });

  it("tells the model to keep paging when KV returns an empty page that isn't the last", async () => {
    vi.spyOn(env.NOTES, "list").mockResolvedValue({ keys: [], list_complete: false, cursor: "next-page", cacheStatus: null } as never);
    const result = await call("list_notes", {});
    expect(result.structuredContent?.nextCursor).toBe("next-page");
    expect(textOf(result)).toContain("More notes exist");
    expect(textOf(result)).not.toContain("no notes yet");
  });

  it("tells the model to start again when KV rejects a cursor", async () => {
    vi.spyOn(env.NOTES, "list").mockRejectedValue(new Error("KV GET failed: 400 Invalid cursor"));
    const result = await call("list_notes", { cursor: "stale" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("without a cursor");
  });

  it("turns a KV outage on a read into a retryable error, without leaking the cause", async () => {
    vi.spyOn(env.NOTES, "get").mockRejectedValue(new Error("KV GET failed: 503 internal-host-7"));
    const result = await call("get_note", { id: "0d6r5xk2m9a-3f9a1b2c" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Try get_note again");
    expect(textOf(result)).not.toContain("internal-host-7");
  });

  it("asks the model to check before retrying a failed create_note", async () => {
    vi.spyOn(env.NOTES, "put").mockRejectedValue(new Error("KV PUT failed: 503"));
    const result = await call("create_note", { customer: "A", title: "x", body: "y" });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("Call list_notes to check");
    expect(textOf(result)).toContain("up to a minute");
  });
});

describe("tool definitions", () => {
  // The hints hosts use for permissions. A wrong value here changes what
  // Claude and ChatGPT do without asking, so the test pins them.
  it("advertises a title, an output schema and the right annotations for every tool", async () => {
    type Tool = { name: string; title?: string; outputSchema?: unknown; annotations?: Record<string, boolean> };
    const { tools: list } = await rpc<{ tools: Tool[] }>("tools/list");
    const tools = Object.fromEntries(list.map((t) => [t.name, t]));

    expect(Object.keys(tools).sort()).toEqual(["create_note", "delete_note", "get_note", "list_notes"]);
    // A "null" type makes a schema less portable: some clients reject it.
    expect(JSON.stringify(list)).not.toContain('"null"');
    for (const tool of list) {
      expect(tool.title).toBeTruthy();
      expect(tool.outputSchema).toBeDefined();
      expect(tool.annotations?.openWorldHint).toBe(false);
    }
    for (const name of ["list_notes", "get_note"]) {
      expect(tools[name]?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    }
    expect(tools.create_note?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    expect(tools.delete_note?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: true });
  });
});

describe("stateless /mcp", () => {
  it("answers 20 concurrent create_note calls, each with its own note", async () => {
    const customers = Array.from({ length: 20 }, (_, i) => `Customer-${i + 1}`);

    // Fire all 20 at once, so they overlap inside the same Worker isolate.
    const results = await Promise.all(
      customers.map((customer) => call("create_note", { customer, title: `Note for ${customer}`, body: "test" })),
    );

    const ids = new Set<string>();
    for (const [i, result] of results.entries()) {
      expect(result.structuredContent?.customer).toBe(customers[i]);
      ids.add(result.structuredContent?.id as string);
    }
    expect(ids.size).toBe(20); // no two notes share an id
  });
});

// The plumbing for talking to /mcp. The tests above only call these when they
// run, so it is fine for them to be defined down here.

type ToolResult = {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
};

function call(tool: string, args: Record<string, unknown>): Promise<ToolResult> {
  return rpc<ToolResult>("tools/call", { name: tool, arguments: args }, tool);
}

function textOf(result: ToolResult): string {
  return result.content[0]?.text ?? "";
}

let nextRequestId = 1;

/**
 * Sends one JSON-RPC request to /mcp and returns its result. Every
 * 2026-07-28 request is self-contained: the protocol version and the client's
 * capabilities travel in _meta, and the method (and tool name) in headers.
 */
async function rpc<T>(method: string, params: Record<string, unknown> = {}, toolName?: string): Promise<T> {
  const response = await exports.default.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        // Real clients always send Host; the handler checks it (DNS rebinding guard).
        Host: "localhost",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2026-07-28",
        "Mcp-Method": method,
        ...(toolName ? { "Mcp-Name": toolName } : {}),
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
  expect(response.status).toBe(200);

  // The handler may answer with plain JSON or a one-event SSE stream.
  let body = await response.text();
  if (response.headers.get("Content-Type")?.includes("text/event-stream")) {
    const data = body.split("\n").find((line) => line.startsWith("data: "));
    if (!data) throw new Error(`No data line in SSE response: ${body}`);
    body = data.slice("data: ".length);
  }
  return (JSON.parse(body) as { result: T }).result;
}
