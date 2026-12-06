import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import type { Caller } from "./auth";
import { Note, NoteId, NoteKind, NoteSummary, createNote, deleteNote, formatNote, getNote, listNotes } from "./notes";

/**
 * Registers the tools. `notes` is the KV namespace the notes live in and
 * `prefix` the signed-in user's key prefix in it (see notes.ts). `caller` is
 * the signed-in user, their company and role, checked for this request.
 * `onNotesChanged` is called after a note is saved or deleted, so the caller
 * can tell clients the resource list changed; the tools don't need to know how.
 *
 * Invalid input never reaches the handlers: the SDK checks it against each
 * tool's input schema first and returns our schema messages to the model as
 * an `isError` result.
 */
export function registerTools(server: McpServer, notes: KVNamespace, prefix: string, caller: Caller, onNotesChanged: () => void): void {
  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "Lists saved account notes, newest first, showing each note's id, customer, kind, title and creation time, but not its full text. " +
        "Use it when the user wants to see, browse or count their notes, or to find a note's id before calling get_note or delete_note. " +
        "Returns at most `limit` notes; if the result has a nextCursor, pass it as `cursor` to get the next page. " +
        "To read one note's full text, use get_note.",
      inputSchema: z.object({
        limit: z
          .number({ error: "limit must be a whole number from 1 to 50, or left out for 20." })
          .int("limit must be a whole number from 1 to 50.")
          .min(1, "limit must be at least 1.")
          .max(50, "limit can be at most 50. To see more notes, page through them with nextCursor.")
          .default(20)
          .describe("How many notes to return, from 1 to 50. Defaults to 20."),
        cursor: z
          .string({ error: "cursor must be the nextCursor text from a previous list_notes call." })
          .min(1, "cursor can't be empty. Leave it out to start from the newest note.")
          .max(1000, "That is not a cursor from list_notes. Leave cursor out to start from the newest note.")
          .optional()
          .describe("The nextCursor value from a previous list_notes call. Leave it out to start from the newest note."),
      }),
      outputSchema: z.object({
        notes: z.array(NoteSummary).describe("Note summaries, newest first."),
        nextCursor: z.string().optional().describe("Pass this as `cursor` for the next page. Absent when there are no more notes."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ limit, cursor }) =>
      guard(
        "list_notes",
        // Deployed KV rejects a cursor it didn't issue, or one that has expired.
        cursor
          ? "That cursor was not accepted: it may be mistyped or expired. Call list_notes again without a cursor to start from the newest note."
          : "The notes store could not be reached just now. Nothing was changed. Try list_notes again in a moment.",
        async () => {
          const page = await listNotes(notes, prefix, limit, cursor);
          const more = "More notes exist: call list_notes again with the nextCursor.";
          let text: string;
          if (page.notes.length > 0) {
            const lines = page.notes.map((n) => `- ${n.id} | ${n.customer} | ${n.kind} | ${n.title} (${n.createdAt})`);
            text = `${page.notes.length} note(s):\n${lines.join("\n")}` + (page.nextCursor ? `\n${more}` : "");
          } else if (page.nextCursor) {
            // KV can return an empty page that isn't the last one.
            text = `No notes on this page. ${more}`;
          } else if (cursor) {
            text = "No more notes after this cursor. Call list_notes without a cursor to start again from the newest note.";
          } else {
            text = "There are no notes yet. Use create_note to save one.";
          }
          return { content: [{ type: "text", text }], structuredContent: page };
        },
      ),
  );

  server.registerTool(
    "get_note",
    {
      title: "Read one account note",
      description:
        "Returns the full text of one account note by its id. " +
        "Use it when the user asks what a specific note says, or wants the details of a note found with list_notes. " +
        "Needs the note's id; if you don't have it, call list_notes first.",
      inputSchema: z.object({
        id: NoteId.describe("The note's id, as returned by list_notes or create_note, for example \"0d6r5xk2m9a-3f9a1b2c\"."),
      }),
      outputSchema: Note,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }) =>
      guard(
        "get_note",
        "The notes store could not be reached just now. Nothing was changed. Try get_note again in a moment.",
        async () => {
          const note = await getNote(notes, prefix, id);
          if (!note) {
            const text =
              `No note has the id "${id}". It may have been deleted, or the id was mistyped. ` +
              "Call list_notes to see the current notes and their ids, then try again with one of those.";
            return { isError: true, content: [{ type: "text", text }] };
          }
          return { content: [{ type: "text", text: formatNote(note) }], structuredContent: note };
        },
      ),
  );

  server.registerTool(
    "create_note",
    {
      title: "Save an account note",
      description:
        "Saves a new note about a customer account, such as a call, meeting or email with a customer, or a follow-up to do. " +
        "Use it only when the user asks to save, record, log or write down a note. Each call creates a separate note; it never edits an existing one. " +
        "Returns the new note's id.",
      // The fields and their limits come from the Note schema, defined once.
      inputSchema: z.object({
        customer: Note.shape.customer.describe("The customer account the note is about, for example \"Karachi Foods\"."),
        kind: NoteKind.default("other").describe(
          "What kind of note this is: call, meeting, email, follow_up (something to do later) or other. Defaults to other.",
        ),
        title: Note.shape.title.describe("A short headline for the note, for example \"Wants a price list on Friday\"."),
        body: Note.shape.body.describe("The full note text, in the user's words."),
      }),
      outputSchema: Note,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false, // adds a note, never changes or removes one
        idempotentHint: false, // calling it twice saves two notes
        openWorldHint: false,
      },
    },
    async (fields) =>
      // If KV fails mid-write, the note may or may not have been saved, and
      // create_note is not idempotent, so the model must check, not retry blindly.
      guard(
        "create_note",
        "The notes store did not confirm the save, so the note may or may not have been saved. " +
          "Call list_notes to check whether it is there before calling create_note again, so it isn't saved twice. " +
          "A new note can take up to a minute to show up, so if it isn't there yet, wait a moment and check again.",
        async () => {
          const note = await createNote(notes, prefix, fields);
          onNotesChanged();
          const text = `Saved note ${note.id} about ${note.customer}: "${note.title}".`;
          return { content: [{ type: "text", text }], structuredContent: note };
        },
      ),
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete an account note",
      description:
        "Permanently deletes one account note by its id. This cannot be undone. " +
        "Use it only when the user clearly asks to delete or remove a specific note. " +
        "Needs the note's id; if you don't have it, call list_notes first to find it. " +
        "Deleting a note that is already gone is not an error: the result says deleted is false.",
      inputSchema: z.object({
        id: NoteId.describe("The id of the note to delete, as returned by list_notes, for example \"0d6r5xk2m9a-3f9a1b2c\"."),
      }),
      outputSchema: z.object({
        id: z.string().describe("The id of the note."),
        deleted: z.boolean().describe("true if a note was deleted; false if there was no note with this id."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true, // removes data for good
        idempotentHint: true, // a repeat call succeeds and changes nothing more
        openWorldHint: false,
      },
    },
    async ({ id }) =>
      guard(
        "delete_note",
        "The notes store did not respond, so the note may or may not have been deleted. Call get_note with the same id to check before trying again. " +
          "A deletion can take up to a minute to show up, so if the note is still there, wait a moment and check again.",
        async () => {
          const deleted = await deleteNote(notes, prefix, id);
          if (deleted) onNotesChanged();
          // A missing note is not an error: a retry after a successful delete
          // must also succeed, because the tool is marked idempotent.
          const text = deleted
            ? `Deleted note ${id}.`
            : `There is no note with the id "${id}", so nothing was deleted. It may already be deleted, or the id may be mistyped; call list_notes to check.`;
          return { content: [{ type: "text", text }], structuredContent: { id, deleted } };
        },
      ),
  );

  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "Lists the people in the signed-in user's company: each person's name, email, role (admin or member) and when they joined. " +
        "Only company admins may use it; for anyone else it returns an error saying so. " +
        "Use it when an admin asks who is in their company or team.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(
          z.object({
            name: z.string(),
            email: z.string(),
            role: z.string().describe("admin or member"),
            joinedAt: z.string().describe("When they joined the company, ISO 8601."),
          }),
        ),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      // The role was read from the member table for this request (src/index.ts),
      // so this check is made on every call. Hiding the tool from members
      // wouldn't be enough: anyone who knows its name can still call it.
      if (caller.role !== "admin") {
        const text =
          "Forbidden (403): only company admins can list the company's members, and you are a member. " +
          "Ask an admin of your company if you need this list.";
        return { isError: true, content: [{ type: "text", text }] };
      }
      return guard(
        "list_company_members",
        "The company directory could not be reached just now. Nothing was changed. Try list_company_members again in a moment.",
        async () => {
          // Only the caller's own company, from the verified token: never from input.
          // The members live in the auth database (D1), read through the
          // Worker's env like index.ts does; the notes store (KV) is the only
          // thing these tools are handed as a parameter.
          const { results: members } = await env.DB.prepare(
            `SELECT u.name, u.email, m.role, m.createdAt AS joinedAt
             FROM member m JOIN "user" u ON u.id = m.userId
             WHERE m.organizationId = ? ORDER BY m.createdAt`,
          )
            .bind(caller.orgId)
            .all<{ name: string; email: string; role: string; joinedAt: string }>();
          const lines = members.map((m) => `- ${m.name} <${m.email}>, ${m.role}, joined ${m.joinedAt}`);
          const text = `${members.length} member(s) in your company:\n${lines.join("\n")}`;
          return { content: [{ type: "text", text }], structuredContent: { members } };
        },
      );
    },
  );
}

/**
 * Runs a tool's KV work and turns an unexpected failure (KV down, a timeout)
 * into a recoverable error, so a tool never throws to the client. The model
 * gets text saying what to do next (book lesson 17.3); the real error is only
 * logged, because it may hold internal details and the model can't fix it.
 */
async function guard(tool: string, onFailure: string, work: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await work();
  } catch (error) {
    // Never log the note text itself: it is the customer's data.
    console.error(JSON.stringify({ event: "tool_failed", tool, error: String(error) }));
    return { isError: true, content: [{ type: "text", text: onFailure }] };
  }
}
