import type { CallToolResult } from "@modelcontextprotocol/server";

/**
 * Runs a tool's database work and turns an unexpected failure (a database
 * that is down, a dropped connection, a timeout) into a recoverable error, so
 * a tool never throws to the client. The model gets text saying what to do
 * next (book lesson 17.3); the real error is only logged, because it may hold
 * internal details and the model can't fix it.
 */
export async function guard(tool: string, onFailure: string, work: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await work();
  } catch (error) {
    // Never the rows: they are the customer's data (book lesson 19.10). A
    // Postgres error's message can quote values from a row (`invalid input
    // syntax for type integer: "..."`, or a key in its detail), so for those
    // only the error code (SQLSTATE, such as 42501) is logged. Other errors,
    // like a dropped connection, hold no data, so their message is logged.
    const code = (error as { code?: unknown }).code;
    console.error(JSON.stringify({ event: "tool_failed", tool, ...(typeof code === "string" ? { code } : { error: String(error) }) }));
    return { isError: true, content: [{ type: "text", text: onFailure }] };
  }
}
