import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// Build a real MCP tools/call request for the 2026-07-28 spec: no session and no
// handshake. The protocol version and client details travel with the request itself,
// and the Mcp-Method and Mcp-Name headers must match the body.
function toolsCall(id: number, tool: string, args: Record<string, unknown>): Request {
  return new Request("http://example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": tool,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: tool,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "stateless-test", version: "1.0.0" },
        },
      },
    }),
  });
}

// Only the parts of the JSON-RPC reply that this test reads.
type GreetReply = {
  id: number;
  result: { content: { text: string }[]; structuredContent: { greeting: string } };
};

describe("stateless server", () => {
  it("answers 20 concurrent greet calls, each with its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Person-${i + 1}`);

    // Start all 20 requests at once, before any of them has finished.
    const responses = await Promise.all(
      names.map((name, i) => exports.default.fetch(toolsCall(i + 1, "greet", { name }))),
    );
    const bodies = await Promise.all(responses.map((r) => r.json() as Promise<GreetReply>));

    names.forEach((name, i) => {
      expect(responses[i].status).toBe(200);
      // The reply belongs to the request with the same id...
      expect(bodies[i].id).toBe(i + 1);
      // ...and contains this request's name, and no other request's name.
      const text: string = bodies[i].result.content[0].text;
      expect(text).toBe(`Hello, ${name}! Welcome to Stockroom.`);
      expect(bodies[i].result.structuredContent.greeting).toBe(text);
      for (const other of names.filter((n) => n !== name)) {
        expect(text).not.toContain(`${other}!`);
      }
    });
  });
});
