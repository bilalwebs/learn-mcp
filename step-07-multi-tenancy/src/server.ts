import { McpServer } from "@modelcontextprotocol/server";
import { registerCompanyTools } from "./company-tools";
import type { Identity } from "./identity";
import { registerMemberTools } from "./members";
import { registerPrompts } from "./prompts";
import { registerSalesResources } from "./resources";
import { registerSalesTools } from "./sales-tools";
import type { TenantEnvelope } from "./tenant-scope";

// What a request gives the server: who is calling. It comes from the verified token and
// the D1 member table (see identity.ts), never from tool arguments.
export interface ServerDeps {
  identity: Identity;
  // The request's tenant context (company, user, current role, tier), built once per request
  // by /mcp (src/index.ts, buildTenantEnvelope). Not used by the tools yet. Handlers can also
  // read the same object from ctx.http.authInfo with tenantFromAuthInfo.
  tenant: TenantEnvelope;
}

// The factory. The handler in mcp.ts calls it once for every request, so each
// request gets its own fresh McpServer. Keep this function free of module-level
// state: anything a request needs must be created inside it.
//
// The sales data is reachable three ways: tools (the model calls them), a resource
// (the app or user attaches the schema) and one prompt (the user picks a workflow).
export function createServer(deps: ServerDeps): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-07",
    version: "0.1.0",
  });
  registerSalesTools(server, deps.identity);
  registerMemberTools(server, deps.identity);
  // The company tools read the request's tenant context (company, user, current role),
  // the same frozen object /mcp built for this request.
  registerCompanyTools(server, deps.tenant);
  registerSalesResources(server);
  registerPrompts(server);
  return server;
}
