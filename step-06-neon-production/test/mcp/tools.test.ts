import { describe, expect, it } from "vitest";
import { call, rpc } from "../setup/mcp";

// What every tool must keep. The sales tools answer in sales.test.ts, and
// tenants.test.ts proves each company sees only its own data.

describe("tool definitions", () => {
  // The hints hosts use for permissions. A wrong value here changes what
  // Claude and ChatGPT do without asking, so the test pins them.
  it("advertises a title, an output schema and the right annotations for every tool", async () => {
    type Tool = { name: string; title?: string; outputSchema?: unknown; annotations?: Record<string, boolean> };
    const { tools: list } = await rpc<{ tools: Tool[] }>("tools/list");
    const tools = Object.fromEntries(list.map((t) => [t.name, t]));

    expect(Object.keys(tools).sort()).toEqual(["answer_business_question", "compare_designs", "describe_schema", "list_company_members"]);
    // A "null" type makes a schema less portable: some clients reject it.
    expect(JSON.stringify(list)).not.toContain('"null"');
    for (const tool of list) {
      expect(tool.title).toBeTruthy();
      expect(tool.outputSchema).toBeDefined();
      expect(tool.annotations?.openWorldHint).toBe(false);
    }
    // Every tool in this step only reads.
    for (const tool of list) expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  });
});

describe("stateless /mcp", () => {
  it("answers 20 concurrent calls, each on its own", async () => {
    // Fire all 20 at once, so they overlap inside the same Worker isolate.
    const results = await Promise.all(Array.from({ length: 20 }, () => call("list_company_members", {})));
    for (const result of results) {
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent?.members).toHaveLength(1); // the test user, alone in their company
    }
  });
});
