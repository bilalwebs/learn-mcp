import { exports } from "cloudflare:workers";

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
  const res = await exports.default.fetch(mcpRequest(id, method, params, name));
  return (await res.json()) as RpcReply;
}

export async function callTool(name: string, args: Record<string, unknown>, id = 1): Promise<Reply> {
  const res = await exports.default.fetch(mcpRequest(id, "tools/call", { name, arguments: args }, name));
  return (await res.json()) as Reply;
}

export async function listTools(id = 1): Promise<{ tools: { name: string; annotations?: Record<string, boolean> }[] }> {
  const res = await exports.default.fetch(mcpRequest(id, "tools/list", {}));
  const body = (await res.json()) as { result: { tools: { name: string; annotations?: Record<string, boolean> }[] } };
  return body.result;
}
