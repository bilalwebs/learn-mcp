import type { AuthInfo } from "@modelcontextprotocol/server";
import type { Identity } from "../src/identity";
import { serveMcp } from "../src/mcp";
import { attachTenant } from "../src/tenant-context";

// /mcp now needs a token signed by this server, which the tests can't mint without
// a signed-in user in D1. So the MCP tests call serveMcp, the code /mcp runs after
// the token is verified, with a fixed identity. test/auth.test.ts checks the token
// gate itself through the real Worker.
export const TEST_IDENTITY: Identity = { userId: "test-user", orgId: "test-org", role: "member" };

// What /mcp attaches after the token check: the identity and, built from it, the request's
// tenant context (frozen, as buildTenantEnvelope makes it). The tier is not used by the tools
// yet; the tenant router still reads it from the tenants table.
function authInfoFor(identity: Identity): AuthInfo {
  const base: AuthInfo = { token: "test-token", clientId: "test-client", scopes: [], extra: { identity } };
  return attachTenant(base, Object.freeze({ ...identity, tier: "shared" as const }));
}

function send(request: Request, identity: Identity = TEST_IDENTITY): Promise<Response> {
  return serveMcp(request, authInfoFor(identity));
}

// What the tests read from a JSON-RPC reply.
export type Reply = {
  id: number;
  result?: {
    content: { type: string; text: string }[];
    structuredContent?: any; // shape differs per tool; each test checks the fields it needs
    isError?: boolean;
  };
  error?: { code: number; message: string };
};

// Build a real MCP request for the 2026-07-28 spec: no session and no handshake.
// The protocol version and client details travel with the request itself, and the
// Mcp-Method and Mcp-Name headers must match the body.
function mcpRequest(id: number, method: string, params: Record<string, unknown>, name?: string): Request {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2026-07-28",
    "mcp-method": method,
  };
  if (name) headers["mcp-name"] = name;
  return new Request("http://example.com/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" },
        },
      },
    }),
  });
}

// Any MCP request that is not a tool call: resources/list, resources/read, prompts/get...
// `name` is what the Mcp-Name header must carry for methods that name their target
// (a prompt name, or a resource URI).
export type RpcReply = {
  id: number;
  result?: any; // shape differs per method; each test checks the fields it needs
  error?: { code: number; message: string; data?: any };
};

export async function rpc(
  method: string,
  params: Record<string, unknown> = {},
  name?: string,
  id = 1,
): Promise<RpcReply> {
  const res = await send(mcpRequest(id, method, params, name));
  return (await res.json()) as RpcReply;
}

export async function callTool(name: string, args: Record<string, unknown>, id = 1): Promise<Reply> {
  const res = await send(mcpRequest(id, "tools/call", { name, arguments: args }, name));
  return (await res.json()) as Reply;
}

// The same call, made as another verified identity (another user, company or role).
export async function callToolAs(identity: Identity, name: string, args: Record<string, unknown>, id = 1): Promise<Reply> {
  const res = await send(mcpRequest(id, "tools/call", { name, arguments: args }, name), identity);
  return (await res.json()) as Reply;
}

export async function listTools(id = 1): Promise<{ tools: { name: string; annotations?: Record<string, boolean> }[] }> {
  const res = await send(mcpRequest(id, "tools/list", {}));
  const body = (await res.json()) as { result: { tools: { name: string; annotations?: Record<string, boolean> }[] } };
  return body.result;
}
