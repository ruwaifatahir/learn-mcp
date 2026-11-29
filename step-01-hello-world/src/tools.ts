import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * Registers this step's tools on a server. It is called from createServer(),
 * so every request gets its own freshly registered tools.
 */
export function registerTools(server: McpServer): void {
  // greet: the smallest possible tool. One required input, one reply.
  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Returns a short, friendly greeting for one person. Use it when the user asks you to greet or say hello to someone by name.",
      inputSchema: z.object({
        name: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .describe("The name of the person to greet, for example \"Ayesha\"."),
      }),
      outputSchema: z.object({
        greeting: z.string().describe("The greeting text."),
      }),
      annotations: {
        readOnlyHint: true, // changes nothing
        idempotentHint: true, // same name, same greeting
        openWorldHint: false, // talks to no outside system
      },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom's MCP server.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );

  // get_time: an optional input with a default, and a recoverable error.
  server.registerTool(
    "get_time",
    {
      title: "Get the current time",
      description:
        "Returns the current date and time in one timezone. Use it when the user asks what time or date it is, here or somewhere else. " +
        "Pass an IANA timezone name such as \"Asia/Karachi\" or \"America/New_York\" (not an abbreviation like \"PST\"). " +
        "If no timezone is given, the time is returned in UTC.",
      inputSchema: z.object({
        timezone: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe(
            "IANA timezone name, for example \"Europe/London\" or \"Asia/Karachi\". Leave it out for UTC.",
          ),
      }),
      outputSchema: z.object({
        timezone: z.string().describe("The IANA timezone the time is given in."),
        iso: z.string().describe("The current instant in ISO 8601 format, in UTC."),
        localTime: z.string().describe("The date and time as a person in that timezone would read it."),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: false, // the answer changes every second
        openWorldHint: false,
      },
    },
    async ({ timezone }) => {
      const zone = timezone ?? "UTC";
      const now = new Date();

      let localTime: string;
      try {
        // Intl throws a RangeError for a timezone it does not know.
        localTime = new Intl.DateTimeFormat("en-GB", {
          timeZone: zone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(now);
      } catch {
        // A clear, recoverable error: the model can fix the name and retry.
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `"${zone}" is not a valid IANA timezone name. Use a name like "Asia/Karachi" or "America/New_York", or leave the timezone out for UTC.`,
            },
          ],
        };
      }

      return {
        content: [{ type: "text", text: `It is ${localTime} in ${zone}.` }],
        structuredContent: { timezone: zone, iso: now.toISOString(), localTime },
      };
    },
  );
}
