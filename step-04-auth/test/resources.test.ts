import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { callTool, rpc, testNoteKey } from "./helpers";

afterEach(() => vi.restoreAllMocks());

async function createNote(title: string, body: string): Promise<string> {
  const reply = await callTool("create_note", { title, body });
  return reply.result?.structuredContent.note.id;
}

const read = (uri: string) => rpc("resources/read", { uri }, uri);

describe("capabilities and the resource template", () => {
  it("advertises tools, resources and prompts, each with listChanged", async () => {
    const { result } = await rpc("server/discover");
    expect(result.capabilities.tools.listChanged).toBe(true);
    expect(result.capabilities.resources.listChanged).toBe(true);
    expect(result.capabilities.prompts.listChanged).toBe(true);
  });

  it("offers the note://{id} template", async () => {
    const { result } = await rpc("resources/templates/list");
    expect(result.resourceTemplates).toHaveLength(1);
    expect(result.resourceTemplates[0]).toMatchObject({
      name: "note",
      uriTemplate: "note://{id}",
      mimeType: "text/markdown",
    });
  });
});

// Notes made by earlier tests in this file can still be in storage, so these tests
// only check the notes they create themselves.
const listedUris = async (): Promise<string[]> =>
  (await rpc("resources/list")).result.resources.map((r: { uri: string }) => r.uri);

describe("resources/list", () => {
  it("lists each saved note as note://<id>, named by its title, without the text", async () => {
    const a = await createNote("Call Acme", "Ask about order 42.");
    const b = await createNote("Reorder paper", "Ten boxes of A4.");

    const { result } = await rpc("resources/list");
    const byUri = Object.fromEntries(result.resources.map((r: { uri: string }) => [r.uri, r]));
    expect(byUri[`note://${a}`]).toMatchObject({ name: "Call Acme", title: "Call Acme", mimeType: "text/markdown" });
    expect(byUri[`note://${b}`]).toMatchObject({ name: "Reorder paper", title: "Reorder paper" });
    expect(JSON.stringify(result.resources)).not.toContain("Ask about order 42");
  });

  it("stops listing a note once it is deleted", async () => {
    const id = await createNote("Temporary", "Delete me.");
    expect(await listedUris()).toContain(`note://${id}`);
    await callTool("delete_note", { id });
    expect(await listedUris()).not.toContain(`note://${id}`);
  });
});

describe("resources/read", () => {
  it("returns the note's title and text as markdown, and asks clients not to reuse the read", async () => {
    const id = await createNote("Call Acme", "Ask about order 42.");
    const { result } = await read(`note://${id}`);
    expect(result.contents).toEqual([
      { uri: `note://${id}`, mimeType: "text/markdown", text: "# Call Acme\n\nAsk about order 42." },
    ]);
    expect(result.ttlMs).toBe(0);
    expect(result.cacheScope).toBe("private");
  });
});

// Resource failures are JSON-RPC errors, not tool-style isError results.
describe("resource errors are protocol errors, not tool errors", () => {
  function expectProtocolError(reply: Awaited<ReturnType<typeof rpc>>) {
    expect(reply.result).toBeUndefined();
    expect(reply.error).toBeDefined();
    return reply.error!;
  }

  it("a note that does not exist", async () => {
    const error = expectProtocolError(await read("note://aaaaaaaaaaaa"));
    expect(error.message).toContain("No saved note matches this URI");
    expect(error.message).toContain("resources/list");
    expect(error.data.uri).toBe("note://aaaaaaaaaaaa");
  });

  it("a note that was deleted", async () => {
    const id = await createNote("Gone soon", "text");
    await callTool("delete_note", { id });
    const error = expectProtocolError(await read(`note://${id}`));
    expect(error.message).toContain("No saved note matches this URI");
  });

  it("a URI that is not a valid note id gets the same error, without echoing the id", async () => {
    const error = expectProtocolError(await read("note://not-a-valid-id"));
    expect(error.message).toContain("No saved note matches this URI");
    expect(error.message).not.toContain("not-a-valid-id");
  });

  it("a stored note that cannot be read: clear message, no parser details", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await env.NOTES.put(testNoteKey("bbbbbbbbbbbb"), "this is not json");
    const error = expectProtocolError(await read("note://bbbbbbbbbbbb"));
    expect(error.message).toContain("cannot be read");
    expect(error.message).toContain("delete_note");
    expect(error.message).not.toContain("Unexpected token");
  });

  it("storage failing during read: a retry message that hides the internal error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(env.NOTES, "get").mockRejectedValue(new Error("KV GET failed: 503 secret-internal-detail"));
    const error = expectProtocolError(await read("note://aaaaaaaaaaaa"));
    expect(error.message).toContain("try the same request again");
    expect(error.message).not.toContain("503");
    expect(error.message).not.toContain("secret-internal-detail");
  });

  it("storage failing during list: the same retry message", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(env.NOTES, "list").mockRejectedValue(new Error("KV LIST failed: 429 secret-internal-detail"));
    const error = expectProtocolError(await rpc("resources/list"));
    expect(error.message).toContain("try the same request again");
    expect(error.message).not.toContain("secret-internal-detail");
  });
});

describe("the tools still work next to the resources", () => {
  it("tool errors stay isError results, unlike resource errors", async () => {
    const reply = await callTool("get_note", { id: "aaaaaaaaaaaa" });
    expect(reply.error).toBeUndefined();
    expect(reply.result?.isError).toBe(true);
  });
});
