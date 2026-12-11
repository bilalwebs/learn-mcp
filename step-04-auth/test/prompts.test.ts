import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { callTool, rpc } from "./helpers";

const getPrompt = (args: Record<string, unknown>) =>
  rpc("prompts/get", { name: "summarize_notes", arguments: args }, "summarize_notes");

describe("summarize_notes prompt", () => {
  it("is listed with one optional tag argument", async () => {
    const { result } = await rpc("prompts/list");
    expect(result.prompts).toHaveLength(1);
    const prompt = result.prompts[0];
    expect(prompt.name).toBe("summarize_notes");
    expect(prompt.arguments).toHaveLength(1);
    expect(prompt.arguments[0]).toMatchObject({ name: "tag", required: false });
  });

  it("without a tag: one user message that points at the notes tools and resources", async () => {
    const { result } = await getPrompt({});
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0].role).toBe("user");
    expect(result.messages[0].content.type).toBe("text");

    const text: string = result.messages[0].content.text;
    expect(text).toContain("list_notes");
    expect(text).toContain("get_note");
    expect(text).toContain("note://");
    expect(text).toContain("Include all of the saved notes");
    expect(text).not.toContain("topic");
  });

  it("with a tag: the tag is a topic word matched by the model, not a data field", async () => {
    const { result } = await getPrompt({ tag: "acme" });
    const text: string = result.messages[0].content.text;
    expect(text).toContain('about "acme"');
    expect(text).toContain("Notes have no tags, so judge by each note's title and text");
    expect(text).toContain("list_notes");
    expect(result.description).toContain("acme");
  });

  it("never asks the model to change or delete notes", async () => {
    const { result } = await getPrompt({});
    expect(result.messages[0].content.text).toContain("do not change or delete any notes");
  });

  it("rejects a tag that is empty, too long or spans lines", async () => {
    for (const tag of ["", "x".repeat(31), "two\nlines"]) {
      const reply = await getPrompt({ tag });
      expect(reply.result, JSON.stringify(tag)).toBeUndefined();
      expect(reply.error?.message, JSON.stringify(tag)).toContain("Invalid arguments for prompt summarize_notes");
    }
  });

  it("has no side effects: getting the prompt reads and writes nothing", async () => {
    await callTool("create_note", { title: "Call Acme", body: "Ask about order 42." });
    const before = await env.NOTES.list();
    await getPrompt({ tag: "acme" });
    await getPrompt({});
    const after = await env.NOTES.list();
    expect(after.keys).toEqual(before.keys);
  });
});
