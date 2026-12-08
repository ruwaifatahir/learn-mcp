import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerTools } from "../src/tools";
import { call, listenAck, mcpClient, rpc, rpcError } from "./mcp";

afterEach(() => {
  vi.restoreAllMocks();
});

type Resource = { uri: string; name: string; title?: string; description?: string; mimeType?: string };
type ReadResult = { contents: { uri: string; mimeType?: string; text?: string }[] };

describe("notes as resources", () => {
  it("advertises the note://{id} template", async () => {
    const { resourceTemplates } = await rpc<{ resourceTemplates: { name: string; uriTemplate: string }[] }>(
      "resources/templates/list",
    );
    expect(resourceTemplates).toContainEqual(expect.objectContaining({ name: "note", uriTemplate: "note://{id}" }));
  });

  it("lists a saved note and reads its full text", async () => {
    const created = await call("create_note", {
      customer: "Karachi Foods",
      kind: "call",
      title: "Wants a price list on Friday",
      body: "Called Ali. He wants the updated price list by Friday.",
    });
    const id = created.structuredContent?.id as string;
    const uri = `note://${id}`;

    const { resources } = await rpc<{ resources: Resource[] }>("resources/list");
    const listed = resources.find((r) => r.uri === uri);
    expect(listed).toMatchObject({
      name: id,
      title: "Karachi Foods: Wants a price list on Friday",
      mimeType: "text/markdown",
    });
    expect(JSON.stringify(listed)).not.toContain("Called Ali"); // no bodies in the list

    const read = await rpc<ReadResult>("resources/read", { uri }, uri);
    expect(read.contents).toHaveLength(1);
    expect(read.contents[0]).toMatchObject({ uri, mimeType: "text/markdown" });
    expect(read.contents[0]?.text).toContain("Called Ali. He wants the updated price list by Friday.");

    // The resource shows exactly what get_note shows.
    const tool = await call("get_note", { id });
    expect(read.contents[0]?.text).toBe(tool.content[0]?.text);
  });

  // The spec: a missing resource is a JSON-RPC error, never empty contents.
  it.each([
    ["a note that doesn't exist", "note://0d6r5xk2m9a-3f9a1b2c"],
    ["an id that can't be a note id", "note://not-a-real-id"],
  ])("returns resource not found for %s", async (_label, uri) => {
    const error = await rpcError("resources/read", { uri }, uri);
    expect(error.code).toBe(-32602);
    expect(error.data).toEqual({ uri });
    expect(error.message).toContain("list_notes");
  });

  it("turns a KV outage into a generic error, without leaking the cause", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(env.NOTES, "get").mockRejectedValue(new Error("KV GET failed: 503 internal-host-7"));
    const uri = "note://0d6r5xk2m9a-3f9a1b2c";
    const error = await rpcError("resources/read", { uri }, uri);
    expect(error.code).toBe(-32603);
    expect(error.message).toContain("Try again");
    expect(error.message).not.toContain("internal-host-7");
  });
});

describe("an account's notes as one resource", () => {
  it("advertises the account://{customer}/notes template", async () => {
    const { resourceTemplates } = await rpc<{ resourceTemplates: { name: string; uriTemplate: string }[] }>(
      "resources/templates/list",
    );
    expect(resourceTemplates).toContainEqual(
      expect.objectContaining({ name: "account_notes", uriTemplate: "account://{customer}/notes" }),
    );
  });

  it("lists each account once and reads all its notes, however the name was typed", async () => {
    await call("create_note", { customer: "lahore  traders", title: "Older", body: "First visit." });
    await new Promise((resolve) => setTimeout(resolve, 5)); // so the next note is clearly newer
    await call("create_note", { customer: "Lahore Traders", title: "Newer", body: "Wants credit terms." });
    await call("create_note", { customer: "Multan Mills", title: "Other", body: "Not about Lahore." });

    const uri = "account://Lahore%20Traders/notes";
    const { resources } = await rpc<{ resources: Resource[] }>("resources/list");
    const lahore = resources.filter((r) => r.uri.startsWith("account://") && r.name.toLowerCase().includes("lahore"));
    expect(lahore).toEqual([
      expect.objectContaining({ uri, name: "Lahore Traders", title: "Lahore Traders: all notes", mimeType: "text/markdown" }),
    ]);
    expect(lahore[0]?.description).toContain("2 note(s)");

    // Reading by a differently typed name finds the same account.
    for (const spelling of [uri, "account://lahore%20traders/notes"]) {
      const text = (await rpc<ReadResult>("resources/read", { uri: spelling }, spelling)).contents[0]?.text ?? "";
      expect(text).toContain("2 note(s) about Lahore Traders");
      expect(text.indexOf("Wants credit terms.")).toBeLessThan(text.indexOf("First visit.")); // newest first
      expect(text).not.toContain("Not about Lahore.");
    }
  });

  it("caps a long account at the newest notes and says where the rest are", async () => {
    for (let i = 0; i < 51; i++) await call("create_note", { customer: "Busy Account", title: `n${i}`, body: "b" });
    const uri = "account://Busy%20Account/notes";
    const text = (await rpc<ReadResult>("resources/read", { uri }, uri)).contents[0]?.text ?? "";
    expect(text).toContain("The newest 50 of 51 notes");
    expect(text).toContain("list_notes");
  });

  it.each([
    ["an account with no notes", "account://Nobody%20Here/notes"],
    ["a name that isn't valid URL-encoding", "account://%E0%A4%A/notes"],
  ])("returns resource not found for %s", async (_label, uri) => {
    const error = await rpcError("resources/read", { uri }, uri);
    expect(error.code).toBe(-32602);
    expect(error.data).toEqual({ uri });
  });
});

// Delivery itself can't be tested end to end here: on Workers, a request
// can't write to another request's stream, so the in-process bus never
// reaches a listener opened by a separate request (see src/index.ts).
// We test the two halves we own instead.
describe("list-changed notifications", () => {
  it("accepts a subscription to resource list changes", async () => {
    expect(await listenAck({ resourcesListChanged: true })).toEqual({ resourcesListChanged: true });
  });

  it("reports a change when a note is saved or deleted, and only then", async () => {
    const onNotesChanged = vi.fn();
    const handler = createMcpHandler(() => {
      const server = new McpServer({ name: "test", version: "0.0.0" });
      registerTools(server, env.NOTES, "org:o1:user:u1:note:", { userId: "u1", orgId: "o1", role: "admin" }, onNotesChanged);
      return server;
    });
    const client = mcpClient(handler.fetch);

    const created = await client.call("create_note", { customer: "A", title: "x", body: "y" });
    expect(onNotesChanged).toHaveBeenCalledTimes(1);

    await client.call("list_notes", {});
    await client.call("get_note", { id: created.structuredContent?.id });
    expect(onNotesChanged).toHaveBeenCalledTimes(1); // reads change nothing

    await client.call("delete_note", { id: created.structuredContent?.id });
    expect(onNotesChanged).toHaveBeenCalledTimes(2);

    await client.call("delete_note", { id: created.structuredContent?.id });
    expect(onNotesChanged).toHaveBeenCalledTimes(2); // already gone: nothing changed
  });
});
