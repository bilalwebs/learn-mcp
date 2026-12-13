import { describe, expect, it } from "vitest";
import { COMPARISONS, COMPARISON_IDS, QUESTIONS, QUESTION_IDS, SCHEMA_TABLES } from "../src/sales-queries";
import { callTool, listTools } from "./helpers";

// These tests need no database. They check what the model is offered and what is
// refused before any query would run: the input is validated before the handler.

describe("the sales tools on offer", () => {
  it("lists the three sales tools and the admin tool, and no notes tools", async () => {
    const { tools } = await listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "answer_business_question",
      "compare_designs",
      "describe_schema",
      "list_company_members",
    ]);
  });

  it("marks every tool read-only and not destructive", async () => {
    const { tools } = await listTools();
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
      expect(tool.annotations?.destructiveHint, tool.name).toBe(false);
    }
  });

  it("offers no way to send SQL, a company or a user", async () => {
    const { tools } = await listTools();
    for (const tool of tools) {
      const names = Object.keys((tool as { inputSchema?: { properties?: object } }).inputSchema?.properties ?? {});
      for (const forbidden of ["sql", "query", "statement", "org", "orgId", "org_id", "company", "user", "userId"]) {
        expect(names, `${tool.name} offers '${forbidden}'`).not.toContain(forbidden);
      }
    }
  });
});

describe("the fixed SQL", () => {
  const everyStatement = [
    ...QUESTION_IDS.map((id) => [`question ${id}`, QUESTIONS[id].sql] as const),
    ...COMPARISON_IDS.flatMap((id) => [
      [`comparison ${id} (flat)`, COMPARISONS[id].flatSql] as const,
      [`comparison ${id} (normalized)`, COMPARISONS[id].normalizedSql] as const,
    ]),
    ...Object.entries(SCHEMA_TABLES).map(([id, t]) => [`row count ${id}`, t.countSql] as const),
  ];

  it("has ten questions", () => {
    expect(QUESTION_IDS).toHaveLength(10);
  });

  it.each(everyStatement)("%s filters on the company ($1)", (_name, sql) => {
    expect(sql).toMatch(/org_id\s*=\s*\$1/);
  });

  it.each(everyStatement)("%s only reads", (_name, sql) => {
    expect(sql).not.toMatch(/\b(insert|update|delete|drop|alter|create|truncate|grant)\b/i);
  });

  it("gives a limit to exactly the questions whose SQL ends in LIMIT $2", () => {
    for (const id of QUESTION_IDS) {
      expect(/LIMIT\s+\$2\s*$/.test(QUESTIONS[id].sql.trim()), id).toBe(QUESTIONS[id].usesLimit);
    }
  });

  it("joins every table on org_id as well as its own key", () => {
    // A join without org_id could pair rows of two companies.
    for (const id of QUESTION_IDS) {
      const joins = QUESTIONS[id].sql.match(/JOIN\s+public\.\w+\s+\w+\s+ON[^\n]*/g) ?? [];
      for (const join of joins) expect(join, `${id}: ${join}`).toMatch(/org_id\s*=/);
    }
  });
});

describe("input is checked before anything runs", () => {
  const cases: [string, string, Record<string, unknown>][] = [
    ["answer_business_question", "a question that is not on the list", { question: "drop_everything" }],
    ["answer_business_question", "free text instead of a question name", { question: "SELECT * FROM customers" }],
    ["answer_business_question", "a limit of zero", { question: "top_products", limit: 0 }],
    ["answer_business_question", "a limit above the maximum", { question: "top_products", limit: 21 }],
    ["answer_business_question", "a limit that is not a whole number", { question: "top_products", limit: 2.5 }],
    ["compare_designs", "a question that is not on the list", { question: "monthly_revenue" }],
    ["describe_schema", "a table that is not on the list", { table: "pg_user" }],
  ];

  it.each(cases)("%s refuses %s with a message that names the fix", async (tool, _label, args) => {
    const reply = await callTool(tool, args);
    expect(reply.error?.message ?? reply.result?.content[0].text).toMatch(/Invalid arguments|must be/);
  });
});
