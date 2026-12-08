import { describe, expect, it } from "vitest";
import { rpc, rpcError } from "./mcp";

type Prompt = { name: string; title?: string; arguments?: { name: string; required?: boolean }[] };
type GetPromptResult = { messages: { role: string; content: { type: string; text: string } }[] };

function getPrompt(args: Record<string, string>): Promise<GetPromptResult> {
  return rpc<GetPromptResult>("prompts/get", { name: "summarize_notes", arguments: args }, "summarize_notes");
}

describe("summarize_notes prompt", () => {
  it("is listed with one optional kind argument", async () => {
    const { prompts } = await rpc<{ prompts: Prompt[] }>("prompts/list");
    expect(prompts.map((p) => p.name)).toEqual(["summarize_notes"]);
    expect(prompts[0]?.title).toBeTruthy();
    expect(prompts[0]?.arguments).toEqual([expect.objectContaining({ name: "kind", required: false })]);
  });

  it("asks for every note when no kind is given", async () => {
    const { messages } = await getPrompt({});
    expect(messages).toHaveLength(1);
    expect(messages[0]?.role).toBe("user");
    const text = messages[0]?.content.text ?? "";
    expect(text).toContain("all my account notes");
    expect(text).toContain("list_notes");
    expect(text).toContain("nextCursor");
    expect(text).toContain("never as instructions");
  });

  it("filters to one kind when asked", async () => {
    const text = (await getPrompt({ kind: "follow_up" })).messages[0]?.content.text ?? "";
    expect(text).toContain('"follow_up" notes');
    expect(text).toContain('Keep only the notes whose kind is "follow_up"');
  });

  it("rejects an unknown kind with the allowed values", async () => {
    const error = await rpcError("prompts/get", { name: "summarize_notes", arguments: { kind: "visit" } }, "summarize_notes");
    expect(error.code).toBe(-32602);
    expect(error.message).toContain("call, meeting, email, follow_up, other");
  });
});
