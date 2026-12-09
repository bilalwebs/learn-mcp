import { describe, expect, it } from "vitest";
import { badNoteInputSchema } from "../src/bad-tool.example";
import { callTool, listTools } from "./helpers";

describe("the deliberately bad tool", () => {
  it("is not registered on the live server", async () => {
    const { tools } = await listTools();
    expect(tools.map((t) => t.name)).not.toContain("note");
  });

  it("accepts input that the good create_note refuses", async () => {
    const junk = "x".repeat(1_000_000);

    // The bad schema lets a one-megabyte string and an empty string straight through...
    expect(badNoteInputSchema.safeParse({ input: junk }).success).toBe(true);
    expect(badNoteInputSchema.safeParse({ input: "" }).success).toBe(true);

    // ...while the good tool refuses both, and says how to fix them.
    const tooLong = await callTool("create_note", { title: "Big", body: junk });
    expect(tooLong.result?.isError).toBe(true);
    expect(tooLong.result?.content[0].text).toContain("body is too long");

    const empty = await callTool("create_note", { title: "", body: "text" });
    expect(empty.result?.isError).toBe(true);
    expect(empty.result?.content[0].text).toContain("title cannot be empty");
  });
});
