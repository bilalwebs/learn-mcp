import {
  COMPARISONS,
  COMPARISON_IDS,
  INSERT_ORDER_LINES_SQL,
  INSERT_ORDER_SQL,
  LIST_ORDERS_SQL,
  LIST_ORDERS_TOTALS_SQL,
  ORDER_CUSTOMER_CHOICES_SQL,
  ORDER_CUSTOMER_SQL,
  ORDER_PRODUCTS_SQL,
  ORDER_PRODUCT_CHOICES_SQL,
  ORDER_RESULT_SQL,
  QUESTIONS,
  QUESTION_IDS,
  SCHEMA_TABLES,
} from "../../src/sales-queries";
import { TENANT_PLACEMENT_SQL } from "../../src/db/router";
import { READ_SETTINGS_SQL, UPSERT_SETTINGS_SQL } from "../../src/settings";

// Every statement that reads or writes a business table, with parameters that run it for one
// company. Shared by the query check (test/db/query-check.test.ts). The two catalog statements
// of describe_schema (columns and constraints) read Postgres's own catalog, not business rows,
// so they are not here.
export interface Statement {
  name: string;
  sql: string;
  kind: "read" | "write";
  params: (orgId: string) => unknown[];
}

export const STATEMENTS: Statement[] = [
  ...QUESTION_IDS.map((id): Statement => ({
    name: `question ${id}`,
    sql: QUESTIONS[id].sql,
    kind: "read",
    params: (org) => (QUESTIONS[id].usesLimit ? [org, 20] : [org]),
  })),
  ...COMPARISON_IDS.flatMap((id): Statement[] => [
    { name: `comparison ${id} (flat)`, sql: COMPARISONS[id].flatSql, kind: "read", params: (org) => [org] },
    { name: `comparison ${id} (normalized)`, sql: COMPARISONS[id].normalizedSql, kind: "read", params: (org) => [org] },
  ]),
  ...Object.entries(SCHEMA_TABLES).map(([id, t]): Statement => ({ name: `row count ${id}`, sql: t.countSql, kind: "read", params: (org) => [org] })),
  { name: "list_orders page", sql: LIST_ORDERS_SQL, kind: "read", params: (org) => [org, null, null, null, null, null, null, 50] },
  { name: "list_orders totals", sql: LIST_ORDERS_TOTALS_SQL, kind: "read", params: (org) => [org, null, null, null, null] },
  { name: "create_order customer", sql: ORDER_CUSTOMER_SQL, kind: "read", params: (org) => [org, 1] },
  { name: "create_order customer choices", sql: ORDER_CUSTOMER_CHOICES_SQL, kind: "read", params: (org) => [org] },
  { name: "create_order products", sql: ORDER_PRODUCTS_SQL, kind: "read", params: (org) => [org, [1, 2, 3, 4]] },
  { name: "create_order product choices", sql: ORDER_PRODUCT_CHOICES_SQL, kind: "read", params: (org) => [org] },
  { name: "create_order result", sql: ORDER_RESULT_SQL, kind: "read", params: (org) => [org, "1001"] },
  { name: "create_order insert order", sql: INSERT_ORDER_SQL, kind: "write", params: (org) => [org, "X", 1] },
  { name: "create_order insert lines", sql: INSERT_ORDER_LINES_SQL, kind: "write", params: (org) => [org, "X", [1], [1], [1]] },
  { name: "tenant router placement", sql: TENANT_PLACEMENT_SQL, kind: "read", params: (org) => [org] },
  { name: "company settings read", sql: READ_SETTINGS_SQL, kind: "read", params: (org) => [org] },
  { name: "company settings upsert", sql: UPSERT_SETTINGS_SQL, kind: "write", params: (org) => [org, null, null, null, "USD", 1, 0] },
];

const KEYWORDS_AFTER_TABLE = /^(WHERE|JOIN|ON|GROUP|ORDER|LEFT|RIGHT|INNER|FULL|CROSS|LIMIT|UNION|EXCEPT|HAVING|AS)$/i;

// The check of the queries themselves (not of what they return). A business statement must
// carry the company ($1) in its WHERE and tie every table it uses to a company column.
// Row-level security hides a statement that forgot this, so no test of results can find it.
export function staticProblems(sql: string, kind: "read" | "write" = "read"): string[] {
  const problems: string[] = [];
  if (kind === "write") {
    // An INSERT must put the company ($1) in org_id: first column, first value.
    if (!/\(\s*org_id\s*,/.test(sql)) problems.push("the INSERT's column list does not start with org_id");
    if (!/(VALUES\s*\(\s*\$1\b|SELECT\s+\$1\b)/i.test(sql)) problems.push("the INSERT does not take org_id from $1");
    return problems;
  }
  if (!/\borg_id\s*=\s*\$1\b/.test(sql)) problems.push("no `org_id = $1` filter");
  // Every table the statement reads, with its alias, must appear in an org_id comparison.
  const reference = /\b(?:FROM|JOIN)\s+((?:public|staging)\.\w+)(?:\s+(\w+))?/gi;
  for (const match of sql.matchAll(reference)) {
    const alias = match[2] && !KEYWORDS_AFTER_TABLE.test(match[2]) ? match[2] : undefined;
    if (!alias) continue; // an unaliased table is covered by the bare `org_id = $1` check above
    const tied = new RegExp(`\\b${alias}\\.org_id\\s*=|=\\s*${alias}\\.org_id\\b`);
    if (!tied.test(sql)) problems.push(`table ${match[1]} (alias ${alias}) is not tied to a company: no ${alias}.org_id comparison`);
  }
  return problems;
}
