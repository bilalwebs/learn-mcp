import { describe, expect, it } from "vitest";
import { callTool } from "./helpers";

describe("stateless server", () => {
  it("handles 20 concurrent create_note calls, each reply holding its own note", async () => {
    const titles = Array.from({ length: 20 }, (_, i) => `Note-${i + 1}`);

    // Start all 20 requests at once, before any of them has finished.
    const replies = await Promise.all(
      titles.map((title, i) => callTool("create_note", { title, body: `Body of ${title}` }, i + 1)),
    );

    const ids = new Set<string>();
    titles.forEach((title, i) => {
      // The reply belongs to the request with the same id...
      expect(replies[i].id).toBe(i + 1);
      // ...and holds this request's note, and no other request's.
      const note = replies[i].result?.structuredContent.note;
      expect(note.title).toBe(title);
      expect(note.body).toBe(`Body of ${title}`);
      ids.add(note.id);
    });
    // Every note got its own id.
    expect(ids.size).toBe(20);

    // The notes were stored in KV, not in memory: 20 separate requests read them all back.
    const reads = await Promise.all([...ids].map((id, i) => callTool("get_note", { id }, 100 + i)));
    const readTitles = reads.map((r) => r.result?.structuredContent.note.title).sort();
    expect(readTitles).toEqual([...titles].sort());
  });
});
