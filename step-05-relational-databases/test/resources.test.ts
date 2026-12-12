import { describe, expect, it } from "vitest";
import { COMPARISON_IDS, QUESTION_IDS } from "../src/sales-queries";
import { rpc } from "./helpers";

const read = (uri: string) => rpc("resources/read", { uri }, uri);

describe("the sales schema resource", () => {
  it("is the only resource, listed as sales://schema", async () => {
    const { result } = await rpc("resources/list");
    expect(result.resources).toHaveLength(1);
    expect(result.resources[0]).toMatchObject({ uri: "sales://schema", mimeType: "text/markdown" });
  });

  it("describes the five tables, the keys and the tools, as markdown", async () => {
    const { result } = await read("sales://schema");
    expect(result.contents).toHaveLength(1);
    expect(result.contents[0].mimeType).toBe("text/markdown");
    const text: string = result.contents[0].text;
    for (const table of ["customers", "categories", "products", "orders", "order_items"]) {
      expect(text).toContain(table);
    }
    expect(text).toContain("org_id");
    expect(text).toContain("describe_schema");
    expect(text).toContain("answer_business_question");
    expect(text).toContain("compare_designs");
  });

  it("names every business question and comparison, so it cannot drift from the tools", async () => {
    const { result } = await read("sales://schema");
    const text: string = result.contents[0].text;
    for (const id of [...QUESTION_IDS, ...COMPARISON_IDS]) expect(text).toContain(id);
  });

  it("holds no company data and no notes", async () => {
    const { result } = await read("sales://schema");
    const text: string = result.contents[0].text;
    expect(text).not.toMatch(/test-org|note:\/\//);
  });

  it("answers an unknown URI with a protocol error", async () => {
    const reply = await read("sales://nothing");
    expect(reply.result).toBeUndefined();
    expect(reply.error).toBeDefined();
  });
});
