import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Identity } from "./identity";
import {
  BODY_MAX,
  CURSOR_MAX,
  CorruptNoteError,
  LIST_LIMIT_DEFAULT,
  LIST_LIMIT_MAX,
  NOTE_ID_PATTERN,
  TITLE_MAX,
  createNote,
  deleteNote,
  getNote,
  listNotes,
} from "./notes";

// The notes live in Workers KV (the NOTES binding), never in the Worker's memory.
// `env` holds the Worker's bindings, not request data, so reading it here, at call
// time, keeps the server stateless.

// ---- Shared input and output pieces (constants only, no request state) ----
//
// Every validation message says which rule was broken and what to do about it. The
// SDK shows it to the model as: "Input validation error: Invalid arguments for tool
// <name>: <field>: <message>".

const idField = z
  .string({ error: "id must be text: the 12-character id of a note, such as '3f9a1c7b2d4e'." })
  .regex(
    NOTE_ID_PATTERN,
    "id must be exactly 12 lowercase hex characters, such as '3f9a1c7b2d4e'. Use list_notes to find real ids.",
  )
  .describe(
    "The id of the note, 12 lowercase hex characters such as '3f9a1c7b2d4e'. " +
      "Get it from list_notes or create_note.",
  );

const noteSummarySchema = z.object({
  id: z.string().describe("The note's id."),
  title: z.string().describe("The note's title."),
  createdAt: z.string().describe("When the note was created, as an ISO 8601 UTC time."),
});

const noteSchema = noteSummarySchema.extend({
  body: z.string().describe("The note's full text."),
});

// ---- Annotations: hosts use these to decide when to ask before running a tool ----

const readTool = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } as const;
const writeTool = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;
const deleteTool = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
} as const;

// ---- Errors ----
//
// A tool never throws at the model. It returns an `isError` result whose text says
// what went wrong and what to try next. The text never contains raw exception
// messages or other internals; those go to the Worker logs instead.

function errorResult(text: string) {
  return { isError: true as const, content: [{ type: "text" as const, text }] };
}

function notFound(id: string) {
  // `id` has already passed the 12-hex-character check, so it is safe to repeat.
  return errorResult(`No note with id '${id}' exists. Use list_notes to see the ids of the saved notes.`);
}

// Runs a tool body and turns anything unexpected into a recoverable error result.
async function guarded<T>(tool: string, run: () => Promise<T>): Promise<T | ReturnType<typeof errorResult>> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof CorruptNoteError) {
      console.error(`${tool}: unreadable note ${err.id}`);
      return errorResult(
        `Note '${err.id}' is stored in a form that cannot be read, so it cannot be shown. ` +
          "Use delete_note with this id to remove it, or list_notes to pick another note.",
      );
    }
    console.error(`${tool} failed:`, err);
    return errorResult(
      "The notes storage did not respond correctly, so nothing was changed by this call. " +
        "This is usually temporary: try the same call again in a minute. " +
        "If it keeps failing, the daily storage limit may be used up.",
    );
  }
}

// What the tools need from the outside: a way to say "the list of notes changed",
// and who is calling. mcp.ts supplies both, so this file never imports the handler
// (that would be a cycle). The identity comes from the verified token and the D1
// member table, never from tool arguments, and scopes every note key to its owner.
export interface NotesDeps {
  onNotesChanged: () => void;
  identity: Identity;
}

// A failed notification must never turn a successful save or delete into an error.
function notifyChanged(deps: NotesDeps): void {
  try {
    deps.onNotesChanged();
  } catch (err) {
    console.error("could not send the resources list-changed notification:", err);
  }
}

export function registerNotesTools(server: McpServer, deps: NotesDeps): void {
  server.registerTool(
    "list_notes",
    {
      title: "List saved notes",
      description:
        "Shows the saved notes, with each note's id, title and created time. " +
        "It does not include the note text; use get_note with an id to read a note in full. " +
        "Returns up to `limit` notes per call. If more exist, the result includes a cursor " +
        "that can be passed back to get the next page. A note saved in the last minute " +
        "may not appear yet.",
      inputSchema: z.object({
        limit: z
          .number({ error: `limit must be a whole number from 1 to ${LIST_LIMIT_MAX}.` })
          .int(`limit must be a whole number from 1 to ${LIST_LIMIT_MAX}, without decimals.`)
          .min(1, `limit must be at least 1. Use a number from 1 to ${LIST_LIMIT_MAX}.`)
          .max(LIST_LIMIT_MAX, `limit cannot be more than ${LIST_LIMIT_MAX}. Use a smaller number and ask for more pages with the cursor.`)
          .default(LIST_LIMIT_DEFAULT)
          .describe(`How many notes to return, 1 to ${LIST_LIMIT_MAX}. Defaults to ${LIST_LIMIT_DEFAULT}.`),
        cursor: z
          .string({ error: "cursor must be text: the nextCursor value from a previous list_notes result." })
          .min(1, "cursor cannot be empty. Leave it out to start from the first page.")
          .max(CURSOR_MAX, "cursor is too long, so it cannot be a real nextCursor. Leave it out to start from the first page.")
          .optional()
          .describe(
            "The nextCursor value from a previous list_notes result, to get the next page. " +
              "Leave it out to start from the beginning.",
          ),
      }),
      outputSchema: z.object({
        notes: z.array(noteSummarySchema).describe("The notes on this page."),
        count: z.number().int().describe("How many notes are on this page."),
        hasMore: z.boolean().describe("True when more notes exist beyond this page."),
        nextCursor: z.string().optional().describe("Pass this as `cursor` to get the next page."),
      }),
      annotations: readTool,
    },
    ({ limit, cursor }) =>
      guarded("list_notes", async () => {
        let page;
        try {
          page = await listNotes(env.NOTES, deps.identity, { limit, cursor });
        } catch (err) {
          // With a cursor, the likeliest cause is a cursor that is not valid.
          if (cursor === undefined) throw err;
          console.error("list_notes failed with a cursor:", err);
          return errorResult(
            "That cursor was not accepted. Call list_notes again without a cursor to start from the first page, " +
              "and pass the nextCursor value exactly as it was returned.",
          );
        }

        // A page with no notes and nothing after it, after a cursor, means the cursor
        // did not point at anything. Say so, rather than claiming there are no notes.
        if (cursor !== undefined && page.notes.length === 0 && !page.hasMore) {
          return errorResult(
            "No notes were found after that cursor. Call list_notes again without a cursor " +
              "to start from the first page.",
          );
        }

        const output = { notes: page.notes, count: page.notes.length, hasMore: page.hasMore, nextCursor: page.nextCursor };
        const lines = page.notes.map((n) => `${n.id}  ${n.title}  (${n.createdAt})`);
        const summary =
          page.notes.length === 0
            ? page.hasMore
              ? "No notes on this page, but more exist. Pass nextCursor to continue."
              : "There are no saved notes."
            : `Showing ${page.notes.length} note(s)${page.hasMore ? "; more exist, pass nextCursor to continue" : ""}:\n${lines.join("\n")}`;
        return { content: [{ type: "text" as const, text: summary }], structuredContent: output };
      }),
  );

  server.registerTool(
    "get_note",
    {
      title: "Read a note",
      description:
        "Reads one saved note in full, with its title, text and created time, given its id. " +
        "Get the id from list_notes or create_note. It cannot search notes by title or text.",
      inputSchema: z.object({ id: idField }),
      outputSchema: z.object({ note: noteSchema }),
      annotations: readTool,
    },
    ({ id }) =>
      guarded("get_note", async () => {
        const note = await getNote(env.NOTES, deps.identity, id);
        if (!note) return notFound(id);
        return {
          content: [{ type: "text" as const, text: `${note.title} (${note.createdAt})\n\n${note.body}` }],
          structuredContent: { note },
        };
      }),
  );

  server.registerTool(
    "create_note",
    {
      title: "Save a new note",
      description:
        "Saves a new note with a title and text, and returns the saved note with its new id. " +
        "It always creates a new note and cannot edit an existing one. " +
        "The note belongs to the signed-in user in their current company: only that user can list, read or delete it.",
      inputSchema: z.object({
        title: z
          .string({ error: "title must be text: a short title for the note." })
          .trim()
          .min(1, "title cannot be empty. Give the note a short title of 1 to " + TITLE_MAX + " characters.")
          .max(TITLE_MAX, `title is too long (maximum ${TITLE_MAX} characters). Shorten it, and put the detail in body.`)
          .describe(`A short title for the note, for example 'Call Acme about the order'. 1 to ${TITLE_MAX} characters.`),
        body: z
          .string({ error: "body must be text: the content of the note." })
          .trim()
          .min(1, "body cannot be empty. Write the text of the note, 1 to " + BODY_MAX + " characters.")
          .max(BODY_MAX, `body is too long (maximum ${BODY_MAX} characters). Shorten it, or split it into several notes.`)
          .describe(`The text of the note. 1 to ${BODY_MAX} characters.`),
      }),
      outputSchema: z.object({ note: noteSchema }),
      annotations: writeTool,
    },
    ({ title, body }) =>
      guarded("create_note", async () => {
        const note = await createNote(env.NOTES, deps.identity, { title, body });
        notifyChanged(deps); // only after the note was really saved
        return {
          content: [{ type: "text" as const, text: `Saved note '${note.title}' with id ${note.id}.` }],
          structuredContent: { note },
        };
      }),
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently deletes one saved note, given its id. This cannot be undone. " +
        "Get the id from list_notes. It deletes one note at a time.",
      inputSchema: z.object({ id: idField }),
      outputSchema: z.object({
        deleted: z.boolean().describe("True when the note was deleted."),
        id: z.string().describe("The id of the deleted note."),
      }),
      annotations: deleteTool,
    },
    ({ id }) =>
      guarded("delete_note", async () => {
        const deleted = await deleteNote(env.NOTES, deps.identity, id);
        if (!deleted) return notFound(id);
        notifyChanged(deps); // only after the note was really deleted
        return {
          content: [{ type: "text" as const, text: `Deleted note ${id}.` }],
          structuredContent: { deleted: true, id },
        };
      }),
  );
}
