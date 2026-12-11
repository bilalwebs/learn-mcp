import { describe, expect, it } from "vitest";
import { callTool, listTools } from "./helpers";

describe("notes tools", () => {
  it("lists exactly the four notes tools and the admin tool, with the right annotations", async () => {
    const { tools } = await listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_company_members",
      "list_notes",
    ]);

    const byName = Object.fromEntries(tools.map((t) => [t.name, t.annotations]));
    // Read tools: read-only, nothing destructive, closed-world.
    const read = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
    expect(byName.list_notes).toEqual(read);
    expect(byName.get_note).toEqual(read);
    // create_note writes but destroys nothing, and repeating it makes another note.
    expect(byName.create_note).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
    // delete_note is the only destructive tool.
    expect(byName.delete_note).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  it("gives every tool a title, and every success a short text summary plus structured content", async () => {
    const { tools } = await listTools();
    for (const t of tools) expect((t as { title?: string }).title, t.name).toBeTruthy();

    const created = await callTool("create_note", { title: "Summary check", body: "Some text." });
    const id: string = created.result?.structuredContent.note.id;
    const replies = {
      create_note: created,
      list_notes: await callTool("list_notes", {}),
      get_note: await callTool("get_note", { id }),
      delete_note: await callTool("delete_note", { id }),
    };
    for (const [name, reply] of Object.entries(replies)) {
      expect(reply.result?.isError, name).toBeUndefined();
      expect(reply.result?.content[0].type, name).toBe("text");
      expect(reply.result?.content[0].text.length, name).toBeGreaterThan(0);
      expect(reply.result?.structuredContent, name).toBeDefined();
    }
  });

  it("creates, reads, lists and deletes a note", async () => {
    const created = await callTool("create_note", { title: "Call Acme", body: "Ask about order 42." });
    const note = created.result?.structuredContent.note;
    expect(note.id).toMatch(/^[a-f0-9]{12}$/);
    expect(note.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const read = await callTool("get_note", { id: note.id });
    expect(read.result?.structuredContent.note).toEqual(note);

    const listed = await callTool("list_notes", {});
    const summaries = listed.result?.structuredContent.notes;
    expect(summaries).toEqual([{ id: note.id, title: "Call Acme", createdAt: note.createdAt }]);
    expect(summaries[0]).not.toHaveProperty("body"); // listing never returns the text

    const deleted = await callTool("delete_note", { id: note.id });
    expect(deleted.result?.structuredContent).toEqual({ deleted: true, id: note.id });

    const gone = await callTool("get_note", { id: note.id });
    expect(gone.result?.isError).toBe(true);
  });

  it("returns a recoverable error that names the next step for an unknown id", async () => {
    for (const tool of ["get_note", "delete_note"]) {
      const reply = await callTool(tool, { id: "aaaaaaaaaaaa" });
      expect(reply.result?.isError).toBe(true);
      expect(reply.result?.content[0].text).toContain("list_notes");
    }
  });

  it("pages through notes with limit and cursor", async () => {
    for (let i = 1; i <= 5; i++) await callTool("create_note", { title: `Page-${i}`, body: "x" });

    const first = await callTool("list_notes", { limit: 2 });
    const firstOut = first.result?.structuredContent;
    expect(firstOut.count).toBe(2);
    expect(firstOut.hasMore).toBe(true);
    expect(typeof firstOut.nextCursor).toBe("string");

    const seen = new Set<string>(firstOut.notes.map((n: { id: string }) => n.id));
    let cursor: string | undefined = firstOut.nextCursor;
    while (cursor) {
      const next = await callTool("list_notes", { limit: 2, cursor });
      const out = next.result?.structuredContent;
      for (const n of out.notes) seen.add(n.id);
      cursor = out.hasMore ? out.nextCursor : undefined;
    }
    expect(seen.size).toBe(5); // every note seen exactly once across the pages
  });

  it("rejects invalid input instead of running the tool", async () => {
    const badInputs: [string, Record<string, unknown>][] = [
      ["get_note", { id: "not-a-valid-id" }],
      ["create_note", { title: "", body: "text" }],
      ["create_note", { title: "T", body: "x".repeat(10_001) }],
      ["list_notes", { limit: 0 }],
      ["list_notes", { limit: 51 }],
    ];
    for (const [tool, args] of badInputs) {
      const reply = await callTool(tool, args);
      // The SDK refuses with a tool error that says which field was wrong.
      const label = `${tool} ${JSON.stringify(args).slice(0, 60)}`;
      expect(reply.result?.isError, label).toBe(true);
      expect(reply.result?.content[0].text, label).toContain("Input validation error");
    }
  });
});
