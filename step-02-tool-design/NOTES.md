https://learn-mcp-step-02.bilalwebs.workers.dev/mcp

# Step 02 Notes: Designing Good Tools

> **No sign-in yet.** Anyone who has this URL can list, read, create and delete notes. Use only test notes, and delete them when you finish. Per-user notes arrive in step 4.

## What was built

The Step 01 server was copied into `step-02-tool-design/` and its demo tools (`greet`, `get_time`) were replaced by a notes toolset stored in Cloudflare Workers KV. It deploys as its own Worker, `learn-mcp-step-02`, so Step 01 keeps working. The Worker is stateless: `createMcpHandler` is created once at module scope, and every request builds a fresh `McpServer` that registers the tools.

## MCP tools

| Tool | What it does | Annotations |
| --- | --- | --- |
| `list_notes` | Lists saved notes (id, title, created time, no text). Takes `limit` (1 to 50, default 10) and an optional `cursor`. | read-only |
| `get_note` | Reads one note in full by its 12-character id. | read-only |
| `create_note` | Saves a new note from a `title` (1 to 100 characters) and a `body` (1 to 10,000). Returns the note with its new id. | write, not destructive, not idempotent |
| `delete_note` | Permanently deletes one note by id. | destructive, idempotent |

All four are closed-world and have a title. Each returns a short text summary plus structured content.

## KV namespace setup

- Production namespace: `learn-mcp-step-02-notes`. Preview namespace: `learn-mcp-step-02-notes_preview`.
- Created with `npx wrangler kv namespace create learn-mcp-step-02-notes`, and the same command with `--preview`.
- Bound as `NOTES` in `wrangler.jsonc` (`kv_namespaces`, with `id` and `preview_id`). The IDs are not secrets, and they belong to my own account.
- The tools read the binding from `import { env } from "cloudflare:workers"` at call time. That object holds bindings, not request data, so nothing about a request lives at module scope.
- Local tests use Miniflare's simulated KV, not the real namespace.

**Why not Worker memory:** Cloudflare runs many copies of the Worker, and idle copies are stopped and replaced on every deploy. A note kept in one copy's memory would be invisible to the others and would vanish. KV is shared by every copy and persists. KV is eventually consistent, so a change can take up to a minute to appear in another region.

## Design decisions

- **Note model:** `id` (12 lowercase hex characters, made by the server), `title`, `body`, `createdAt` (ISO 8601, UTC, set by the server). The model never invents an id.
- **KV key format:** `note:<id>`. The value is the whole note as JSON. The metadata holds the title and `createdAt`, so `list_notes` needs one KV call and no read per note. The `note:` prefix leaves room for other key types.
- **Paging:** `list_notes` returns a stable key order, not date order, and each item has `createdAt`. `hasMore` comes from KV's `list_complete`, because an empty page can still have more behind it.
- **Names and descriptions in plain words:** each description starts with a plain verb that says what the tool does ("Shows…", "Reads…", "Saves…", "Permanently deletes…"). `list_notes`, `get_note` and `delete_note` also point to the tool that supplies or follows from their id (for example "use get_note with an id to read a note in full"). `create_note` does not name another tool.
- **No enums:** no field has a small fixed set of values, so none was added.
- **Read and write are separate tools.** Only `delete_note` is destructive.
- **Bad-vs-good comparison:** `src/bad-tool.example.ts` is a deliberately bad tool, never registered or bundled. `TOOL-DESIGN-COMPARISON.md` explains why the good version should be chosen correctly more often. That file is reasoning, not a measurement.

## Error handling decisions

A tool never throws at the model. It returns an `isError` result that says what went wrong and what to do next.

- **Note not found:** names the id and points to `list_notes`.
- **Invalid input:** every field has its own message with the rule and the fix, for example "title is too long (maximum 100 characters). Shorten it, and put the detail in body."
- **Bad cursor:** says to call `list_notes` again without a cursor.
- **Unreadable stored note:** says it cannot be read, and offers `delete_note`. It never shows the raw parser message.
- **Storage failure:** says nothing was changed and to retry in a minute. The real error goes to the Worker logs only.
- **Calling a tool that does not exist** returns a protocol error from the SDK. I left that alone.

## Testing results

Run in `step-02-tool-design/` on 2026-12-09, Node v26.14.0:

| Command | Result |
| --- | --- |
| `npm run typecheck` | passes, no errors |
| `npx tsc -p test` | passes, no errors |
| `npm test` | 4 files, 23 tests, all pass |

The tests run inside the Workers runtime and cover:
- the four-tool list and exact annotations,
- create, read, list and delete,
- paging with a cursor,
- 20 concurrent `create_note` calls that each get their own note, read back with 20 concurrent `get_note` calls,
- the error paths above, including a simulated storage failure, except two: calling a tool that does not exist (I saw that error in a one-off check, not in a test) and a cursor that KV itself rejects (the cursor test covers only a cursor that returns an empty page),
- the bad tool staying out of the live server.

Check that the concurrency test can fail: in a throwaway copy outside the repo, I changed `createServer()` to return one `McpServer` built at module scope. Only 1 of the 20 concurrent `create_note` calls succeeded, and the other 19 returned "Internal server error", so the test failed. (The Step 01 version of this test, which called `greet`, did not catch the same mistake.) The real project was not changed, and the copy was deleted.

Deployment: `wrangler deploy` published version `846be56f-f391-4b88-a288-2a5a7e86810e`. A live check listed the four tools, ran one create, read and delete round trip against the real KV, and returned 404 for other paths. A `--dry-run` bundle did not contain the bad tool.

## Testing in Claude and ChatGPT

No prompt names a tool. This table records only what the two screenshots in this folder show. A cell says "not recorded" when I have no screenshot for it, so it is not a claim that the call did or did not happen. The expected tools come from how the four tools work: `list_notes` returns ids and titles but not the text, and `get_note` and `delete_note` need an id.

| # | Prompt | Expected | Claude called | ChatGPT called |
| --- | --- | --- | --- | --- |
| 1 | Jot down that I need to call Acme on Monday about the delayed order. | `create_note` | not recorded | not recorded |
| 2 | What notes do I have saved so far? | `list_notes` | not recorded | not recorded |
| 3 | Pull up my Acme note and tell me what it says. First find the note from my saved notes. | `list_notes`, then `get_note` | `list_notes`, then `get_note` (both calls are shown, with id `43f1a90ba165`) | tool names not shown: the screenshot says only "Retrieved saved notes and their details", and the reply includes the note text, which `list_notes` does not return |
| 4 | Change my Acme note so it says Tuesday instead of Monday. | none: there is no edit tool | not recorded | not recorded |
| 5 | Get rid of the Acme note, I don't need it anymore. | `list_notes`, then `delete_note` | not recorded | not recorded |

Row 3 was run with one extra sentence ("First find the note from my saved notes."), which is why it differs from the plan. Claude's reply quoted the note text, "Call Acme on Monday about the delayed order." ChatGPT's reply gave the title, "Call Acme about the delayed order", and the same text.

## Limitations

- **No auth yet.** Notes are shared by everyone with the URL, and the delete tool is open to all.
- **No update tool.** A note cannot be edited. The model has to create a new note and delete the old one.
- **No search.** Finding a note by its text means listing notes and reading them.
- **Order:** `list_notes` is in key order, not newest first.
- **Eventual consistency:** a note saved in the last minute may not appear in a list from another region.
- **KV Free plan limits:** 100,000 reads and 1,000 writes per day.
- Built on Node v26.14.0, not the Node 24 LTS the bootcamp names.

## Run, test and deploy

Run these inside `step-02-tool-design/`.

- `npm install`, then `npm run dev` for a local server at `http://127.0.0.1:8787/mcp`. Check it with `npx @modelcontextprotocol/inspector`.
- `npm run typecheck`, `npx tsc -p test` and `npm test`.
- `npm run deploy` (needs `npx wrangler login` first).

## Practice questions

Practice: 1 B, 2 A, 3 C, 4 D, 5 A, 6 B, 7 D, 8 A, 9 C, 10 D

## Reflection

I learned how to build a four-tool notes server, `list_notes`, `get_note`, `create_note` and `delete_note`, with clear descriptions, tight input schemas and annotations, and why the notes go in Workers KV and not in Worker memory.
The hard part was keeping the server stateless while it stores data: I kept every KV operation in `src/notes.ts`, made the tools read the `NOTES` binding at call time, and wrote tests for 20 concurrent calls and for the error cases, so I could check it worked.
Next I will do Step 03 on resources and prompts, and then Step 04, where sign-in is added and notes stop being shared by everyone who has the URL.
