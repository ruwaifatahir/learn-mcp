import {
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  ResourceTemplate,
  type McpServer,
} from "@modelcontextprotocol/server";
import {
  Note,
  NoteId,
  accountUri,
  formatNote,
  getAccountNotes,
  getNote,
  listAccounts,
  listNotes,
  noteUri,
} from "./notes";

const MIME_TYPE = "text/markdown";

/**
 * How many notes resources/list shows: the newest ones. MCP allows paging
 * resources/list, but the SDK's McpServer doesn't support it: it returns one
 * flat list. So we cap it rather than read the whole namespace on every
 * listing. Older notes can still be read by URI, and list_notes pages
 * through all of them.
 */
const LISTED_NOTES = 100;

/**
 * Accounts are found by reading note metadata, newest first, because KV can't
 * group by customer. This caps how many notes one listing or read looks at.
 * From step 5 the notes move to Neon, where this becomes one indexed query.
 */
const SCANNED_NOTES = 1000;

/** The most notes one account resource includes, newest first, to keep it small enough for a model's context. */
const NOTES_PER_ACCOUNT = 50;

/**
 * Publishes the notes as resources, so the host app or the user can attach
 * them to the conversation on purpose (tools are the model's choice;
 * resources are the app's and user's):
 *
 * - note://{id}: one note.
 * - account://{customer}/notes: all of one customer's notes, as one document.
 *
 * `notes` is the KV namespace the notes live in. `prefix` is the signed-in
 * user's key prefix (see notes.ts), so only their own notes are listed and read.
 */
export function registerNoteResources(server: McpServer, notes: KVNamespace, prefix: string): void {
  server.registerResource(
    "note",
    new ResourceTemplate(noteUri("{id}"), {
      // Built from the KV metadata alone, so listing never reads note bodies.
      list: async () => {
        const { notes: summaries } = await withReadFailure("note://", () => listNotes(notes, prefix, LISTED_NOTES));
        return {
          resources: summaries.map((note) => ({
            uri: noteUri(note.id),
            name: note.id,
            title: `${note.customer}: ${note.title}`,
            description: `${note.kind} note, created ${note.createdAt}`,
            mimeType: MIME_TYPE,
            annotations: { lastModified: note.createdAt },
          })),
        };
      },
    }),
    {
      title: "Account note",
      description:
        "One saved account note: the customer, kind, title, creation time and full text. Attach it to give the conversation that note.",
      mimeType: MIME_TYPE,
    },
    async (uri, { id }) => {
      // The spec says servers MUST validate every resource URI. An id that
      // can't be a note id is simply a resource that doesn't exist.
      const parsed = NoteId.safeParse(id);
      const note = parsed.success ? await withReadFailure(uri.href, () => getNote(notes, prefix, parsed.data)) : null;
      if (!note) {
        throw new ResourceNotFoundError(
          uri.href,
          `No note at ${uri.href}. It may have been deleted, or the id is wrong. Call list_notes to see the current notes.`,
        );
      }
      return { contents: [{ uri: uri.href, mimeType: MIME_TYPE, text: formatNote(note) }] };
    },
  );

  server.registerResource(
    "account_notes",
    // Must match accountUri in notes.ts.
    new ResourceTemplate("account://{customer}/notes", {
      // Built from KV metadata alone, like the note listing.
      list: async () => {
        const accounts = await withReadFailure("account://", () => listAccounts(notes, prefix, SCANNED_NOTES));
        return {
          resources: accounts.map((account) => ({
            uri: accountUri(account.customer),
            name: account.customer,
            title: `${account.customer}: all notes`,
            description: `${account.noteCount} note(s), the latest from ${account.latestAt}`,
            mimeType: MIME_TYPE,
            annotations: { lastModified: account.latestAt },
          })),
        };
      },
    }),
    {
      title: "All notes for an account",
      description: `Every saved note about one customer account, newest first (up to ${NOTES_PER_ACCOUNT}), in one document. Attach it to give the conversation the account's history.`,
      mimeType: MIME_TYPE,
    },
    async (uri, { customer }) => {
      // The template hands over the name still URL-encoded, so decode it and
      // check it like any customer name. Anything that isn't one is an
      // account that doesn't exist.
      const parsed = Note.shape.customer.safeParse(decodeName(String(customer)));
      const account = parsed.success
        ? await withReadFailure(uri.href, () => getAccountNotes(notes, prefix, parsed.data, NOTES_PER_ACCOUNT, SCANNED_NOTES))
        : null;
      if (!account || account.notes.length === 0) {
        throw new ResourceNotFoundError(
          uri.href,
          `No notes for the account at ${uri.href}. The customer may be spelled differently. Call list_notes to see the customers.`,
        );
      }
      return { contents: [{ uri: uri.href, mimeType: MIME_TYPE, text: formatAccount(account.notes, account.total) }] };
    },
  );
}

/** An account's notes as one document: a short header, then each note as get_note shows it. */
function formatAccount(notes: Note[], total: number): string {
  const customer = notes[0]!.customer; // never empty here: an empty account is "not found"
  let header: string;
  if (notes.length < total) {
    header = `The newest ${notes.length} of ${total} notes about ${customer}, newest first. Call list_notes to find the older ones.`;
  } else {
    header = `${total} note(s) about ${customer}, newest first.`;
  }
  return [header, ...notes.map(formatNote)].join("\n\n---\n\n");
}

/** Decodes a URL-encoded name, or returns null if it isn't valid URL-encoding. */
function decodeName(encoded: string): string | null {
  try {
    return decodeURIComponent(encoded);
  } catch {
    return null;
  }
}

/**
 * Runs a KV read for a resource. A resource result has no isError, so an
 * unexpected failure (KV down, a timeout) becomes a JSON-RPC internal error
 * whose message says what to do. As with the tools' guard, the real error is
 * only logged, because it may hold internal details.
 */
async function withReadFailure<T>(uri: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    // Never log the note text itself: it is the customer's data.
    console.error(JSON.stringify({ event: "resource_failed", uri, error: String(error) }));
    throw new ProtocolError(ProtocolErrorCode.InternalError, "The notes store could not be reached just now. Try again in a moment.");
  }
}
