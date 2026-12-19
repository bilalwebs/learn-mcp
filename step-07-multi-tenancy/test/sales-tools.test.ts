import { describe, expect, it } from "vitest";
import {
  COMPARISONS,
  COMPARISON_IDS,
  LIST_ORDERS_SQL,
  LIST_ORDERS_TOTALS_SQL,
  QUESTIONS,
  QUESTION_IDS,
  SCHEMA_TABLES,
  SUMMARY_GROUPS,
  SUMMARY_GROUP_IDS,
  decodeOrdersCursor,
  encodeOrdersCursor,
} from "../src/sales-queries";
import { callTool, listTools } from "./helpers";

// These tests need no database. They check what the model is offered and what is
// refused before any query would run: the input is validated before the handler.

describe("the sales tools on offer", () => {
  it("lists the sales tools, the admin tool and the company tools, and no notes tools", async () => {
    const { tools } = await listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "answer_business_question",
      "compare_designs",
      "create_order",
      "describe_schema",
      "get_company_settings",
      "get_sales_summary",
      "invite_member",
      "list_company_members",
      "list_my_companies",
      "list_orders",
      "remove_member",
      "update_company_settings",
    ]);
  });

  // The writes: create_order (here), and the company tools that change settings or members
  // (their annotations are checked in test/company-tools.test.ts).
  const WRITE_TOOLS = ["create_order", "update_company_settings", "invite_member", "remove_member"];

  it("marks every tool except the writes read-only and not destructive", async () => {
    const { tools } = await listTools();
    for (const tool of tools.filter((t) => !WRITE_TOOLS.includes(t.name))) {
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
      expect(tool.annotations?.destructiveHint, tool.name).toBe(false);
    }
  });
  it("marks create_order as a write that adds data, is not destructive and is not safe to repeat", async () => {
    const { tools } = await listTools();
    const tool = tools.find((t) => t.name === "create_order");
    expect(tool?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
  });
  it("offers no way to set a price or an order id on create_order", async () => {
    const { tools } = await listTools();
    const tool = tools.find((t) => t.name === "create_order") as { inputSchema?: { properties?: Record<string, { items?: { properties?: object } }> } };
    const top = Object.keys(tool.inputSchema?.properties ?? {});
    const lineFields = Object.keys(tool.inputSchema?.properties?.items?.items?.properties ?? {});
    for (const forbidden of ["price", "unitPrice", "unit_price", "orderId", "order_id", "orderDate"]) {
      expect(top, forbidden).not.toContain(forbidden);
      expect(lineFields, forbidden).not.toContain(forbidden);
    }
    expect(lineFields.sort()).toEqual(["productId", "quantity"]);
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
    ["list_orders page", LIST_ORDERS_SQL] as const,
    ["list_orders totals", LIST_ORDERS_TOTALS_SQL] as const,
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

describe("get_sales_summary reuses the named questions", () => {
  it.each(SUMMARY_GROUP_IDS)("groupBy %s runs an existing question that filters on the company", (group) => {
    const question = QUESTIONS[SUMMARY_GROUPS[group]];
    expect(question, group).toBeDefined();
    expect(question.sql).toMatch(/org_id\s*=\s*\$1/);
  });
  it("covers exactly the three groupings the README names", () => {
    expect([...SUMMARY_GROUP_IDS].sort()).toEqual(["customer", "month", "product"]);
  });
});
describe("list_orders SQL and cursor", () => {
  it("joins every table on org_id as well as its own key", () => {
    for (const sql of [LIST_ORDERS_SQL, LIST_ORDERS_TOTALS_SQL]) {
      const joins = sql.match(/JOIN\s+public\.\w+\s+\w+\s+ON[^\n]*/g) ?? [];
      expect(joins.length).toBeGreaterThan(0);
      for (const join of joins) expect(join).toMatch(/org_id\s*=/);
    }
  });
  it("takes the page size as a parameter, never in the SQL text", () => {
    expect(LIST_ORDERS_SQL.trim()).toMatch(/LIMIT\s+\$8$/);
  });
  it("round-trips a cursor", () => {
    const cursor = { ts: "2026-11-20T15:10:00.000000", id: "1008" };
    expect(decodeOrdersCursor(encodeOrdersCursor(cursor))).toEqual(cursor);
  });
  it("round-trips an order id with unusual characters", () => {
    const cursor = { ts: "2026-01-12T10:15:00.123456", id: "ORD-é/ü+1" };
    expect(decodeOrdersCursor(encodeOrdersCursor(cursor))).toEqual(cursor);
  });
  it.each([
    ["text that is not base64", "not a cursor!!"],
    ["base64 of something that is not JSON", btoa("hello")],
    ["JSON without the fields", btoa(JSON.stringify({ a: 1 }))],
    ["a timestamp that is not a timestamp", btoa(JSON.stringify({ ts: "yesterday", id: "1" }))],
    ["an empty id", btoa(JSON.stringify({ ts: "2026-01-12T10:15:00.000000", id: "" }))],
    ["an id that is not text", btoa(JSON.stringify({ ts: "2026-01-12T10:15:00.000000", id: { orgId: "x" } }))],
  ])("refuses %s", (_label, text) => {
    expect(decodeOrdersCursor(text)).toBeNull();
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
    ["list_orders", "a date that does not exist", { fromDate: "2026-02-31" }],
    ["list_orders", "a date in the wrong format", { toDate: "12/03/2026" }],
    ["list_orders", "an empty customer filter", { customer: "   " }],
    ["list_orders", "a page size of zero", { pageSize: 0 }],
    ["list_orders", "a page size above the maximum", { pageSize: 26 }],
    ["list_orders", "a page size that is not a whole number", { pageSize: 2.5 }],
    ["list_orders", "an empty cursor", { cursor: "" }],
    ["get_sales_summary", "a grouping that is not on the list", { groupBy: "region" }],
    ["get_sales_summary", "no grouping", {}],
    ["get_sales_summary", "a limit of zero", { groupBy: "product", limit: 0 }],
    ["get_sales_summary", "a limit above the maximum", { groupBy: "product", limit: 21 }],
    ["create_order", "no customer", { items: [{ productId: 1, quantity: 1 }] }],
    ["create_order", "a customer id that is not a whole number", { customerId: 1.5, items: [{ productId: 1, quantity: 1 }] }],
    ["create_order", "a customer id of zero", { customerId: 0, items: [{ productId: 1, quantity: 1 }] }],
    ["create_order", "no items", { customerId: 1 }],
    ["create_order", "an empty list of items", { customerId: 1, items: [] }],
    ["create_order", "too many lines", { customerId: 1, items: Array.from({ length: 21 }, (_, i) => ({ productId: i + 1, quantity: 1 })) }],
    ["create_order", "a quantity of zero", { customerId: 1, items: [{ productId: 1, quantity: 0 }] }],
    ["create_order", "a negative quantity", { customerId: 1, items: [{ productId: 1, quantity: -3 }] }],
    ["create_order", "a quantity that is not a whole number", { customerId: 1, items: [{ productId: 1, quantity: 1.5 }] }],
    ["create_order", "a quantity above the maximum", { customerId: 1, items: [{ productId: 1, quantity: 1001 }] }],
    ["create_order", "a quantity written as text", { customerId: 1, items: [{ productId: 1, quantity: "5" }] }],
    ["create_order", "a product id of zero", { customerId: 1, items: [{ productId: 0, quantity: 1 }] }],
    ["create_order", "a line with no product", { customerId: 1, items: [{ quantity: 1 }] }],
    ["create_order", "the same product on two lines", { customerId: 1, items: [{ productId: 1, quantity: 1 }, { productId: 1, quantity: 2 }] }],
  ];

  it.each(cases)("%s refuses %s with a message that names the fix", async (tool, _label, args) => {
    const reply = await callTool(tool, args);
    expect(reply.error?.message ?? reply.result?.content[0].text).toMatch(/Invalid arguments|must be/);
  });
});
