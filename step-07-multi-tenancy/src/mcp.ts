import type { AuthInfo } from "@modelcontextprotocol/server";
import { createMcpHandler, type StatelessMcpHandler } from "agents/mcp/server";
import { identityFromAuthInfo } from "./identity";
import { createServer, type ServerDeps } from "./server";
import { tenantFromAuthInfo } from "./tenant-context";

// What the server for one request is built from: the verified identity and the request's
// tenant context, both read from the AuthInfo that /mcp attached (src/index.ts). Nothing here
// builds a tenant context or reads the request body: the factory only reads what /mcp made.
// The two must describe the same caller; if they don't, the request fails.
export function serverDepsFromAuthInfo(authInfo: AuthInfo | undefined): ServerDeps {
  const identity = identityFromAuthInfo(authInfo);
  const tenant = tenantFromAuthInfo(authInfo);
  if (tenant.orgId !== identity.orgId || tenant.userId !== identity.userId || tenant.role !== identity.role) {
    throw new Error("The tenant context and the verified identity describe different callers");
  }
  return { identity, tenant };
}

// Created once, when the Worker starts. It holds only a reference to the factory,
// never a built server and never any request data. It serves exactly /mcp.
//
// The factory receives this request's AuthInfo (passed in by serveMcp below) and gives
// the verified identity and tenant context to the server. A request without them fails.
const handler: StatelessMcpHandler = createMcpHandler((ctx) => createServer(serverDepsFromAuthInfo(ctx.authInfo)), { route: "/mcp" });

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
