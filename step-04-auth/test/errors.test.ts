import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { callTool, testNoteKey } from "./helpers";

afterEach(() => vi.restoreAllMocks());

// Every failure must come back as an error result the model can read and act on:
// it says what was wrong and what to do next, and it never shows raw internals.
function errorText(reply: Awaited<ReturnType<typeof callTool>>): string {
  expect(reply.error, "should be a tool error, not a protocol error").toBeUndefined();
  expect(reply.result?.isError).toBe(true);
  return reply.result?.content[0].text ?? "";
}

describe("invalid input: the message names the field and the fix", () => {
  const cases: [string, Record<string, unknown>, string[]][] = [
    ["get_note", { id: "not-a-valid-id" }, ["id must be exactly 12", "list_notes"]],
    ["get_note", {}, ["id must be text"]],
    ["create_note", { title: "", body: "text" }, ["title cannot be empty"]],
    ["create_note", { title: "x".repeat(101), body: "text" }, ["title is too long", "100"]],
    ["create_note", { title: "T", body: "x".repeat(10_001) }, ["body is too long", "10000"]],
    ["create_note", { title: "only a title" }, ["body must be text"]],
    ["list_notes", { limit: 0 }, ["limit must be at least 1"]],
    ["list_notes", { limit: 51 }, ["limit cannot be more than 50", "cursor"]],
    ["list_notes", { limit: 2.5 }, ["whole number"]],
    ["list_notes", { limit: "ten" }, ["limit must be a whole number from 1 to 50"]],
  ];
  for (const [tool, args, phrases] of cases) {
    it(`${tool} ${JSON.stringify(args).slice(0, 50)}`, async () => {
      const text = errorText(await callTool(tool, args));
      expect(text).toContain("Input validation error");
      for (const phrase of phrases) expect(text).toContain(phrase);
    });
  }
});

describe("a note that is not there", () => {
  it("get_note and delete_note say so and point to list_notes", async () => {
    for (const tool of ["get_note", "delete_note"]) {
      const text = errorText(await callTool(tool, { id: "aaaaaaaaaaaa" }));
      expect(text).toContain("No note with id 'aaaaaaaaaaaa' exists");
      expect(text).toContain("list_notes");
    }
  });
});

describe("a cursor that does not work", () => {
  it("is reported as a bad cursor, not as 'no notes'", async () => {
    await callTool("create_note", { title: "One", body: "x" });
    const text = errorText(await callTool("list_notes", { cursor: "garbage-cursor" }));
    expect(text).toContain("without a cursor");
    expect(text).not.toContain("There are no saved notes");
  });
});

describe("a stored note that cannot be read", () => {
  it("explains the problem, offers delete_note, and does not leak the parser message", async () => {
    await env.NOTES.put(testNoteKey("bbbbbbbbbbbb"), "this is not json");
    const text = errorText(await callTool("get_note", { id: "bbbbbbbbbbbb" }));
    expect(text).toContain("cannot be read");
    expect(text).toContain("delete_note");
    expect(text).not.toContain("Unexpected token");
    expect(text).not.toContain("JSON");

    // delete_note really can remove it, so the advice is true.
    const deleted = await callTool("delete_note", { id: "bbbbbbbbbbbb" });
    expect(deleted.result?.structuredContent).toEqual({ deleted: true, id: "bbbbbbbbbbbb" });
  });
});

describe("the storage itself fails", () => {
  it("returns a retry message and hides the internal error", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {}); // the failure is logged on purpose
    vi.spyOn(env.NOTES, "put").mockRejectedValue(new Error("KV PUT failed: 429 secret-internal-detail"));

    const text = errorText(await callTool("create_note", { title: "T", body: "B" }));
    expect(text).toContain("nothing was changed");
    expect(text).toContain("try the same call again");
    expect(text).not.toContain("429");
    expect(text).not.toContain("secret-internal-detail");
  });
});
