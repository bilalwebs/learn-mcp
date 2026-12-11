import { McpServer } from "@modelcontextprotocol/server";
import { registerMemberTools } from "./members";
import { registerPrompts } from "./prompts";
import { registerNoteResources } from "./resources";
import { registerNotesTools, type NotesDeps } from "./tools";

// The factory. The handler in mcp.ts calls it once for every request, so each
// request gets its own fresh McpServer. Keep this function free of module-level
// state: anything a request needs must be created inside it.
//
// The same notes are reachable three ways: tools (the model calls them), resources
// (the app or user attaches a note) and one prompt (the user picks a workflow).
export function createServer(deps: NotesDeps): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-04",
    version: "0.1.0",
  });

  registerNotesTools(server, deps);
  registerMemberTools(server, deps.identity);
  registerNoteResources(server, deps.identity);
  registerPrompts(server);

  return server;
}
