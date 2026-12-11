import type { AuthInfo } from "@modelcontextprotocol/server";
import { createMcpHandler, type StatelessMcpHandler } from "agents/mcp/server";
import { identityFromAuthInfo } from "./identity";
import { createServer } from "./server";

// Created once, when the Worker starts. It holds only a reference to the factory,
// never a built server and never any request data. It serves exactly /mcp.
//
// It must be created once because notifications belong to the handler instance:
// handler.notify.resourcesChanged() reaches only the clients that opened a
// subscriptions/listen stream on this same handler, in this same Worker copy.
// The factory runs per request, and it hands the tools a function that calls back
// into the handler. That function is only called later, during a request, so the
// handler exists by then. Clients on another Worker copy are not told: they can
// still call resources/list at any time.
//
// The factory also receives this request's AuthInfo (passed in by serveMcp below)
// and gives the verified identity to the tools. A request without one fails.
const handler: StatelessMcpHandler = createMcpHandler(
  (ctx) =>
    createServer({
      identity: identityFromAuthInfo(ctx.authInfo),
      onNotesChanged: () => handler.notify.resourcesChanged(),
    }),
  { route: "/mcp" },
);

// Serve one MCP request for a caller whose token has already been verified.
// index.ts calls it only from inside requireMcpAuth.
export function serveMcp(request: Request, authInfo: AuthInfo): Promise<Response> {
  return handler.fetch(request, { authInfo });
}

// Answer a CORS preflight (OPTIONS /mcp). The handler replies to OPTIONS with CORS
// headers before it calls the factory, so no server is built and no tool runs.
export function serveMcpPreflight(request: Request): Promise<Response> {
  return handler.fetch(request);
}
