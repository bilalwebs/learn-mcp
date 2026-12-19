import { beforeAll, describe, expect, it } from "vitest";
import { COMPARISON_IDS, QUESTION_IDS, SCHEMA_TABLE_IDS } from "../../src/sales-queries";
import { callToolAs } from "../helpers";
import { identityFor, pointAtTestDatabase, testDb } from "./support";

// Tenant isolation. Three companies share one database:
//   org-alpha  the demo data
//   org-beta   the same data, but its first customer is renamed 'Beta Only Ltd'
//   org-empty  no data at all
// The same tool call, made as each company, must only ever see that company's rows.
describe.skipIf(!testDb)("tenant isolation in the sales tools", () => {
  let alpha: ReturnType<typeof identityFor>;
  let beta: ReturnType<typeof identityFor>;
  let empty: ReturnType<typeof identityFor>;
  beforeAll(() => {
    const { orgs } = pointAtTestDatabase();
    alpha = identityFor(orgs.alpha);
    beta = identityFor(orgs.beta);
    empty = identityFor(orgs.empty);
  });

  // Every sales tool call, with the arguments that exercise all of its statements.
  const everyCall: [string, Record<string, unknown>][] = [
    ...SCHEMA_TABLE_IDS.map((table): [string, Record<string, unknown>] => ["describe_schema", { table }]),
    ...QUESTION_IDS.map((question): [string, Record<string, unknown>] => ["answer_business_question", { question, limit: 20 }]),
    ...COMPARISON_IDS.map((question): [string, Record<string, unknown>] => ["compare_designs", { question }]),
  ];

  // Each call opens its own connection to Neon, so they run side by side.
  async function allResults(identity: ReturnType<typeof identityFor>): Promise<string> {
    const replies = await Promise.all(everyCall.map(([tool, args]) => callToolAs(identity, tool, args)));
    return replies.map((reply) => JSON.stringify(reply)).join("\n");
  }

  const WHOLE_SWEEP_TIMEOUT = 120_000;

  it("never shows company alpha anything that belongs to company beta", async () => {
    const seen = await allResults(alpha);
    expect(seen).toContain("Amina Khan"); // alpha's own customer, so the calls really returned data
    expect(seen).not.toContain("Beta Only Ltd");
  }, WHOLE_SWEEP_TIMEOUT);

  it("shows company beta its own data, including the renamed customer", async () => {
    const seen = await allResults(beta);
    expect(seen).toContain("Beta Only Ltd");
    expect(seen).not.toContain("Amina Khan");
  }, WHOLE_SWEEP_TIMEOUT);

  it("does not add companies up: alpha's totals are one company's, not two or three", async () => {
    // Three companies hold the same order lines, so a query missing its org filter
    // would report 2684.40 or 4026.60.
    const reply = await callToolAs(alpha, "answer_business_question", { question: "average_order_value" });
    expect(reply.result!.structuredContent.rows[0]).toEqual({ orders: 8, revenue: 1342.2, average_order_value: 167.78 });
    const schema = await callToolAs(alpha, "describe_schema", { table: "order_items" });
    expect(schema.result!.structuredContent.tables[0].rowsInYourCompany).toBe(13);
  });

  it("gives a company with no data empty answers, never another company's", async () => {
    // Each call opens its own connection to Neon, so ask every question side by side (as
    // allResults does) instead of one after another; then check each answer.
    const replies = await Promise.all(
      QUESTION_IDS.map((question) => callToolAs(empty, "answer_business_question", { question, limit: 20 })),
    );
    for (const [i, question] of QUESTION_IDS.entries()) {
      const reply = replies[i]!;
      expect(reply.result?.isError, question).toBeUndefined();
      const out = reply.result!.structuredContent;
      // average_order_value is one row of nulls and zero, the others have no rows.
      if (question === "average_order_value") expect(out.rows[0]).toEqual({ orders: 0, revenue: null, average_order_value: null });
      else expect(out.rowCount, question).toBe(0);
      expect(reply.result!.content[0].text).not.toContain("Amina");
    }
  });

  it("tells a company with no data to load some, and compares nothing", async () => {
    const reply = await callToolAs(empty, "answer_business_question", { question: "top_products" });
    expect(reply.result!.content[0].text).toContain("No rows for your company");
    const cmp = await callToolAs(empty, "compare_designs", { question: "revenue_by_category" });
    expect(cmp.result?.isError).toBe(true);
    expect(cmp.result!.content[0].text).toContain("No rows for your company");
  });

  it("reports zero rows in every table for a company with no data", async () => {
    const reply = await callToolAs(empty, "describe_schema", {});
    const counts = (reply.result!.structuredContent.tables as { name: string; rowsInYourCompany: number }[]).map((t) => t.rowsInYourCompany);
    expect(counts).toEqual([0, 0, 0, 0, 0, 0]);
  });

  it("ignores a company named in the arguments: only the verified identity decides", async () => {
    // The tools have no company argument. Sending one must neither work nor leak.
    for (const extra of [{ orgId: beta.orgId }, { org_id: beta.orgId }, { company: beta.orgId }, { sql: "SELECT * FROM public.customers" }]) {
      const reply = await callToolAs(alpha, "answer_business_question", { question: "best_customers", limit: 20, ...extra });
      expect(JSON.stringify(reply), JSON.stringify(extra)).not.toContain("Beta Only Ltd");
    }
  });

  it("answers each company from its own identity even when calls interleave", async () => {
    const replies = await Promise.all(
      [alpha, beta, empty, alpha, beta, empty].map((who) =>
        callToolAs(who, "answer_business_question", { question: "orders_per_customer" }),
      ),
    );
    const names = replies.map((r) => (r.result!.structuredContent.rows as { customer_name: string }[]).map((row) => row.customer_name).sort());
    expect(names[0]).toEqual(["Amina Khan", "Bilal Traders", "Sana Retail"]);
    expect(names[1]).toEqual(["Beta Only Ltd", "Bilal Traders", "Sana Retail"]);
    expect(names[2]).toEqual([]);
    expect(names[3]).toEqual(names[0]);
    expect(names[4]).toEqual(names[1]);
    expect(names[5]).toEqual([]);
  });
});
