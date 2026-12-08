import { McpServer } from "@modelcontextprotocol/server";
import { registerGetTime, registerGreet } from "./tools";

// The factory. The handler in index.ts calls it once for every request, so each
// request gets its own fresh McpServer. Keep this function free of module-level
// state: anything a request needs must be created inside it.
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "0.1.0",
  });

  registerGreet(server);
  registerGetTime(server);

  return server;
}
