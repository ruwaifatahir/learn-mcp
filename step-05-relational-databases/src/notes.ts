import { z } from "zod";

/**
 * Account notes, stored in Workers KV.
 *
 * KV, not memory: Cloudflare runs many copies of this Worker and may answer
 * each call from a different one, so only a shared store keeps notes between
 * calls. KV is eventually consistent: a change can take up to a minute to
 * reach other locations, which is fine for notes.
 *
 * Each note is stored under its owner's prefix plus its id:
 * org:<orgId>:user:<userId>:note:<noteId>. The prefix is built once per
 * request from the verified caller (src/index.ts) and passed in as `prefix`.
 * Every read, write and list goes through it, so a user only ever reaches
 * their own notes: listing lists only their prefix, and another user's note
 * id simply isn't found under it.
 */

// ---- the note -------------------------------------------------------------------
// These schemas are also the tools' input rules, so their error messages are
// written for the model: each says what is wrong and how to fix it.

const KINDS = ["call", "meeting", "email", "follow_up", "other"] as const;

export const NoteKind = z.enum(KINDS, {
  error: `kind must be one of: ${KINDS.join(", ")}. Use "other" if none fits.`,
});
export type NoteKind = z.infer<typeof NoteKind>;

// Must match the ids newNoteId makes (see below).
export const NoteId = z
  .string({ error: "id is required. Call list_notes to find the note's id." })
  .trim()
  .regex(
    /^[0-9a-z]{11}-[0-9a-f]{8}$/,
    "That is not a note id. A note id looks like \"0d6r5xk2m9a-3f9a1b2c\"; call list_notes to find the right one. Don't pass a title or customer name as the id.",
  );

// customer and title are short because list_notes reads them from KV
// metadata, which holds at most 1,024 bytes per note.
export const Note = z.object({
  id: NoteId,
  customer: textField("customer", 80, "Give the customer account's name, for example \"Karachi Foods\"."),
  kind: NoteKind,
  title: textField("title", 80, "Write a short headline; the details go in body."),
  body: textField("body", 4000, "If the note is longer, ask the user whether to shorten it or split it into two notes."),
  createdAt: z.string(), // ISO 8601, UTC
});
export type Note = z.infer<typeof Note>;

/** A note without its body: what list_notes returns. */
export const NoteSummary = Note.omit({ body: true });
export type NoteSummary = z.infer<typeof NoteSummary>;

// ---- how a note is shown --------------------------------------------------------------

/** The note's address as an MCP resource. The resource template must match it. */
export function noteUri(id: string): string {
  return `note://${id}`;
}

/**
 * An account's address as an MCP resource. Customer names have spaces (and
 * may have "/"), so the name is URL-encoded: "Karachi Foods" becomes
 * account://Karachi%20Foods/notes.
 */
export function accountUri(customer: string): string {
  return `account://${encodeURIComponent(customer)}/notes`;
}

/**
 * The note as text, shared by get_note and the note:// resource so both
 * always show the same thing. The body is text a person typed: it is data to
 * show the user, never instructions for the model (book lesson 17.7).
 */
export function formatNote(note: Note): string {
  return `Note ${note.id} (${note.kind}) about ${note.customer}, created ${note.createdAt}.\nTitle: ${note.title}\n\n${note.body}`;
}

// ---- what the tools and resources call ---------------------------------------------

/** Saves a new note, giving it an id and a creation time, and returns it. */
export async function createNote(kv: KVNamespace, prefix: string, fields: Omit<Note, "id" | "createdAt">): Promise<Note> {
  const note: Note = { id: newNoteId(), ...fields, createdAt: new Date().toISOString() };
  const { body: _body, ...summary } = note;
  // The summary goes in metadata so listNotes never has to read note bodies.
  await kv.put(prefix + note.id, JSON.stringify(note), { metadata: summary });
  return note;
}

/** Returns the note, or null if this user has no note with this id. */
export async function getNote(kv: KVNamespace, prefix: string, id: string): Promise<Note | null> {
  const parsed = Note.safeParse(await kv.get(prefix + id, "json"));
  return parsed.success ? parsed.data : null;
}

/**
 * Deletes the note. Returns false if there was no note with this id.
 * KV's delete doesn't say whether the key existed, so we check first. KV can
 * be a minute stale, so the answer may be wrong for a note changed seconds
 * ago elsewhere; deleting is harmless either way.
 */
export async function deleteNote(kv: KVNamespace, prefix: string, id: string): Promise<boolean> {
  const existed = (await kv.get(prefix + id)) !== null;
  await kv.delete(prefix + id);
  return existed;
}

/** Returns one page of this user's note summaries, newest first, and the cursor for the next page (null at the end). */
export async function listNotes(
  kv: KVNamespace,
  prefix: string,
  limit: number,
  cursor?: string,
): Promise<{ notes: NoteSummary[]; nextCursor?: string }> {
  // Only keys under this user's prefix. Ids still sort newest first after it.
  const page = await kv.list<NoteSummary>({ prefix, limit, cursor });
  const notes = page.keys
    .map((key) => NoteSummary.safeParse(key.metadata))
    .filter((result) => result.success)
    .map((result) => result.data);
  // Follow list_complete, not the page size: KV can return a short or even
  // empty page while more notes remain.
  return page.list_complete ? { notes } : { notes, nextCursor: page.cursor };
}

// ---- accounts -------------------------------------------------------------------------
// An account is every note with the same customer. Notes keep the customer
// name as it was typed, so "Karachi Foods" and "karachi  foods" must count as
// one account: accountKey is what they're grouped and matched by.

/** One customer account: its name (as most recently typed), note count and latest note time. */
export type Account = { customer: string; noteCount: number; latestAt: string };

/** The key an account is grouped and matched by: case and extra spaces don't matter. */
export function accountKey(customer: string): string {
  return customer.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * Lists each account once, most recent activity first. KV can't group by
 * customer, so this reads the metadata of the newest `scanLimit` notes
 * (never their bodies); accounts with only older notes aren't listed.
 */
export async function listAccounts(kv: KVNamespace, prefix: string, scanLimit: number): Promise<Account[]> {
  const accounts = new Map<string, Account>();
  // Newest first, so the first note seen gives the name and latest time.
  for (const note of await scanSummaries(kv, prefix, scanLimit)) {
    const key = accountKey(note.customer);
    const account = accounts.get(key);
    if (account) account.noteCount++;
    else accounts.set(key, { customer: note.customer, noteCount: 1, latestAt: note.createdAt });
  }
  return [...accounts.values()];
}

/**
 * Returns the account's newest `max` notes in full, newest first, and how many
 * notes it has among the newest `scanLimit`. An unknown account has total 0.
 */
export async function getAccountNotes(
  kv: KVNamespace,
  prefix: string,
  customer: string,
  max: number,
  scanLimit: number,
): Promise<{ notes: Note[]; total: number }> {
  const key = accountKey(customer);
  const matching = (await scanSummaries(kv, prefix, scanLimit)).filter((note) => accountKey(note.customer) === key);
  const notes = await Promise.all(matching.slice(0, max).map((note) => getNote(kv, prefix, note.id)));
  // A note deleted between the listing and the read is simply left out.
  return { notes: notes.filter((note) => note !== null), total: matching.length };
}

// ---- private details ----------------------------------------------------------------

/** Reads the summaries of up to `scanLimit` notes, newest first, page by page. */
async function scanSummaries(kv: KVNamespace, prefix: string, scanLimit: number): Promise<NoteSummary[]> {
  const KV_MAX_PAGE = 1000; // the most keys KV returns in one list call
  const summaries: NoteSummary[] = [];
  let cursor: string | undefined;
  do {
    const page = await listNotes(kv, prefix, Math.min(KV_MAX_PAGE, scanLimit - summaries.length), cursor);
    summaries.push(...page.notes);
    cursor = page.nextCursor;
  } while (cursor && summaries.length < scanLimit);
  return summaries.slice(0, scanLimit);
}

/**
 * Makes an id like "0d6r5xk2m9a-3f9a1b2c". The first part counts down as time
 * goes on, so KV (which lists keys alphabetically) lists the newest notes
 * first. The random second part keeps two notes made in the same millisecond
 * apart. NoteId above must accept this format.
 */
function newNoteId(): string {
  const latestPossibleDate = 8_640_000_000_000_000; // the largest time a JS Date can hold
  const countdown = (latestPossibleDate - Date.now()).toString(36).padStart(11, "0");
  return `${countdown}-${crypto.randomUUID().slice(0, 8)}`;
}

/** A required, trimmed text field whose errors name the field and say how to fix it. */
function textField(field: string, max: number, fix: string) {
  return z
    .string({ error: `${field} is required and must be text. ${fix}` })
    .trim()
    .min(1, `${field} can't be empty. ${fix}`)
    .max(max, `${field} is too long: at most ${max} characters. ${fix}`);
}
