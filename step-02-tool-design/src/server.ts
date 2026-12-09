import { McpServer } from "@modelcontextprotocol/server";
import { registerNotesTools } from "./tools";

// The factory. The handler in index.ts calls it once for every request, so each
// request gets its own fresh McpServer. Keep this function free of module-level
// state: anything a request needs must be created inside it.
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-02",
    version: "0.1.0",
  });

  registerNotesTools(server);

  return server;
}
