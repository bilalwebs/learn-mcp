import { env } from "cloudflare:workers";
import {
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  ResourceTemplate,
  type McpServer,
} from "@modelcontextprotocol/server";
import type { Identity } from "./identity";
import { CorruptNoteError, LIST_LIMIT_MAX, NOTE_ID_PATTERN, getNote, listNotes } from "./notes";

// Notes as MCP resources. Each saved note is reachable at note://<id>.
//
// Resources are read, not called: the app or user chooses which notes to attach to a
// chat. Their errors are protocol errors (a JSON-RPC `error`), which is how the
// MCP spec reports a resource that cannot be read. That is different from the
// tools in tools.ts, which return `isError` results the model reads and acts on.
//
// Like the tools, everything here reads the NOTES binding at call time and keeps
// nothing at module level.

const MARKDOWN = "text/markdown";

export const noteUri = (id: string): string => `note://${id}`;

// One error for "this URI does not point at a note", whether the id is malformed or
// simply not there. The message never repeats the raw id.
function noteNotFound(uri: string): ResourceNotFoundError {
  return new ResourceNotFoundError(
    uri,
    "No saved note matches this URI. Note URIs look like note://3f9a1c7b2d4e. " +
      "Use resources/list to see the saved notes, or the list_notes tool.",
  );
}

// Anything unexpected from KV becomes a clear protocol error. The real error goes to
// the Worker logs only.
function storageError(operation: string, err: unknown): ProtocolError {
  console.error(`${operation} failed:`, err);
  return new ProtocolError(
    ProtocolErrorCode.InternalError,
    "The notes storage did not respond correctly. This is usually temporary: " +
      "try the same request again in a minute.",
  );
}

// `identity` is the verified caller, so the list and reads see only their own notes.
export function registerNoteResources(server: McpServer, identity: Identity): void {
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      // resources/list. The SDK's list handler passes no cursor, so this returns one
      // page: at most LIST_LIMIT_MAX notes. list_notes can page through the rest.
      list: async () => {
        try {
          const page = await listNotes(env.NOTES, identity, { limit: LIST_LIMIT_MAX });
          return {
            resources: page.notes.map((note) => ({
              uri: noteUri(note.id),
              name: note.title,
              title: note.title, // otherwise every entry would show the template's "Saved note"
              description: `Saved note, created ${note.createdAt}`,
              mimeType: MARKDOWN,
            })),
          };
        } catch (err) {
          throw storageError("resources/list", err);
        }
      },
    }),
    {
      title: "Saved note",
      description: "One saved note. Reading it returns the note's title and text as markdown.",
      mimeType: MARKDOWN,
      // Notes can be deleted, and from step 4 they belong to one user: never reuse a read.
      cacheHint: { ttlMs: 0, cacheScope: "private" },
    },
    // resources/read
    async (uri, variables) => {
      const id = Array.isArray(variables.id) ? variables.id[0] : variables.id;
      if (!id || !NOTE_ID_PATTERN.test(id)) throw noteNotFound(uri.href);

      let note;
      try {
        note = await getNote(env.NOTES, identity, id);
      } catch (err) {
        if (err instanceof CorruptNoteError) {
          console.error(`resources/read: unreadable note ${err.id}`);
          throw new ProtocolError(
            ProtocolErrorCode.InternalError,
            "This note is stored in a form that cannot be read. " +
              "It can be removed with the delete_note tool.",
          );
        }
        throw storageError("resources/read", err);
      }
      if (!note) throw noteNotFound(uri.href);

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: MARKDOWN,
            text: `# ${note.title}\n\n${note.body}`,
          },
        ],
      };
    },
  );
}
