import type { CallToolResult } from "@modelcontextprotocol/server";
import type { TenantContext } from "./tenant";

/**
 * Runs a tool's database work and turns an unexpected failure (a database
 * that is down, a dropped connection, a timeout) into a recoverable error, so
 * a tool never throws to the client. The model gets text saying what to do
 * next (book lesson 17.3); the real error is only logged, because it may hold
 * internal details and the model can't fix it.
 */
export async function guard(
  tenant: TenantContext,
  tool: string,
  onFailure: string,
  work: () => Promise<CallToolResult>,
): Promise<CallToolResult> {
  try {
    return await work();
  } catch (error) {
    // The log line names the company, person and request (book lesson 18.12),
    // so one company's failures can be found without reading anyone's data.
    // Never the rows: they are the customer's data (book lesson 19.10). A
    // Postgres error's message can quote values from a row (`invalid input
    // syntax for type integer: "..."`, or a key in its detail), so for those
    // only the error code (SQLSTATE, such as 42501) is logged. Other errors,
    // like a dropped connection, hold no data, so their message is logged.
    const code = (error as { code?: unknown }).code;
    console.error(
      JSON.stringify({
        event: "tool_failed",
        tool,
        orgId: tenant.orgId,
        userId: tenant.userId,
        requestId: tenant.requestId,
        ...(typeof code === "string" ? { code } : { error: String(error) }),
      }),
    );
    return { isError: true, content: [{ type: "text", text: onFailure }] };
  }
}
