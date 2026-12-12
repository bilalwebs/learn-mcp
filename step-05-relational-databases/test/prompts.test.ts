import { describe, expect, it } from "vitest";
import { rpc } from "./helpers";

const getPrompt = (args: Record<string, unknown>) =>
  rpc("prompts/get", { name: "explore_sales", arguments: args }, "explore_sales");

describe("explore_sales prompt", () => {
  it("is the only prompt, with one optional focus argument", async () => {
    const { result } = await rpc("prompts/list");
    expect(result.prompts).toHaveLength(1);
    const prompt = result.prompts[0];
    expect(prompt.name).toBe("explore_sales");
    expect(prompt.arguments).toHaveLength(1);
    expect(prompt.arguments[0]).toMatchObject({ name: "focus", required: false });
  });

  it("without a focus: one user message that points at the schema resource and the tools", async () => {
    const { result } = await getPrompt({});
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0].role).toBe("user");
    expect(result.messages[0].content.type).toBe("text");
    const text: string = result.messages[0].content.text;
    expect(text).toContain("sales://schema");
    expect(text).toContain("describe_schema");
    expect(text).toContain("answer_business_question");
    expect(text).toContain("monthly_revenue");
  });

  it("with a focus: names the questions for that focus", async () => {
    const { result } = await getPrompt({ focus: "customers" });
    const text: string = result.messages[0].content.text;
    expect(text).toContain("focusing on customers");
    expect(text).toContain("best_customers");
    expect(result.description).toContain("customers");
  });

  it("only reads: it says nothing is changed and mentions no write tool", async () => {
    const { result } = await getPrompt({});
    const text: string = result.messages[0].content.text;
    expect(text).toContain("nothing is changed");
    expect(text).not.toMatch(/create_|delete_|update_/);
  });

  it("rejects a focus that is not one of the three", async () => {
    const reply = await getPrompt({ focus: "everything" });
    expect(reply.result).toBeUndefined();
    expect(reply.error?.message).toContain("Invalid arguments for prompt explore_sales");
  });
});
