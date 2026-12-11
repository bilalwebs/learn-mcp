import { env } from "cloudflare:workers";
import { createExecutionContext } from "cloudflare:test";
import { createMcpHandler } from "agents/mcp/server";
import { describe, expect, it, vi } from "vitest";
import { createServer } from "../src/server";
import { TEST_IDENTITY } from "./helpers";

// The notification itself goes out through handler.notify.resourcesChanged(), which
// reaches clients with an open subscriptions/listen stream on the same handler.
// This test runtime refuses to share a stream between two requests ("Cannot perform
// I/O on behalf of a different request"), so the end-to-end stream is checked by hand
// against `npm run dev` (see NOTES.md). Here we check the part we wrote: that the
// tools call the notify callback after a real create or delete, and never otherwise.

function request(id: number, name: string, args: Record<string, unknown>): Request {
  return new Request("http://example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "test", version: "1.0.0" },
        },
      },
    }),
  });
}

describe("resources list-changed notification", () => {
  it("is requested after a real create or delete, and only then", async () => {
    const onNotesChanged = vi.fn();
    const handler = createMcpHandler(() => createServer({ identity: TEST_IDENTITY, onNotesChanged }), { route: "/mcp" });
    const call = async (id: number, name: string, args: Record<string, unknown>) => {
      const res = await handler(request(id, name, args), env, createExecutionContext());
      return (await res.json()) as { result?: { structuredContent?: any; isError?: boolean } };
    };

    // Calls that change nothing request nothing.
    await call(1, "create_note", { title: "", body: "invalid input" });
    await call(2, "delete_note", { id: "aaaaaaaaaaaa" }); // no such note
    await call(3, "list_notes", {});
    expect(onNotesChanged).not.toHaveBeenCalled();

    // A real create requests one notification...
    const created = await call(4, "create_note", { title: "Call Acme", body: "Ask about order 42." });
    expect(onNotesChanged).toHaveBeenCalledTimes(1);

    // ...and a real delete requests another.
    await call(5, "delete_note", { id: created.result?.structuredContent.note.id });
    expect(onNotesChanged).toHaveBeenCalledTimes(2);
  });

  it("a failing notification never turns a successful save into an error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const handler = createMcpHandler(
      () => createServer({ identity: TEST_IDENTITY, onNotesChanged: () => { throw new Error("no stream"); } }),
      { route: "/mcp" },
    );
    const res = await handler(request(1, "create_note", { title: "Still saved", body: "x" }), env, createExecutionContext());
    const reply = (await res.json()) as { result?: { isError?: boolean; structuredContent?: any } };
    expect(reply.result?.isError).toBeUndefined();
    expect(reply.result?.structuredContent.note.title).toBe("Still saved");
  });
});
