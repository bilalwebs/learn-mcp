import type { Identity } from "../../src/identity";
import { COMPARISON_IDS, QUESTION_IDS, SCHEMA_TABLE_IDS, SUMMARY_GROUP_IDS } from "../../src/sales-queries";
import { callToolAs, type Reply } from "../helpers";
import { everything, limited } from "./fixtures";

// Tool-call helpers for the cross-tenant suite. Tools are called as a verified identity
// (test/helpers.ts), the way /mcp calls them after the token check, so a test chooses exactly
// which company and role it acts as. sessions.ts drives the same tools through real tokens.

export type ToolCall = readonly [tool: string, args: Record<string, unknown>];

// Every read-only sales tool call, with arguments that run all of its statements.
export const SALES_READ_CALLS: readonly ToolCall[] = [
  ["describe_schema", {}],
  ...SCHEMA_TABLE_IDS.map((table): ToolCall => ["describe_schema", { table }]),
  ...QUESTION_IDS.map((question): ToolCall => ["answer_business_question", { question, limit: 20 }]),
  ["list_orders", {}],
  ...SUMMARY_GROUP_IDS.map((groupBy): ToolCall => ["get_sales_summary", { groupBy }]),
  ...COMPARISON_IDS.map((question): ToolCall => ["compare_designs", { question }]),
];

// The company tools that only read (they need the caller's D1 user and membership).
export const COMPANY_READ_CALLS: readonly ToolCall[] = [
  ["list_my_companies", {}],
  ["get_company_settings", {}],
];

// Tool arguments that try to name another company. No tool has such a field: each must be
// ignored. Spread into any tool's arguments.
export function companyArguments(orgId: string): Record<string, unknown>[] {
  return [{ orgId }, { org_id: orgId }, { organizationId: orgId }, { companyId: orgId }, { tenant: orgId }];
}

export interface Sweep {
  replies: Reply[];
  // Every reply as one string, to search for another company's data.
  text: string;
}

// Make every call as one identity, a few at a time (each call opens its own Neon connection).
export async function sweep(identity: Identity, calls: readonly ToolCall[] = SALES_READ_CALLS): Promise<Sweep> {
  const replies = await limited(calls, ([tool, args]) => callToolAs(identity, tool, args));
  return { replies, text: replies.map(everything).join("\n") };
}

// The calls whose reply was an error, as "tool {args}", for a readable failure message.
export function failedCalls(calls: readonly ToolCall[], replies: readonly Reply[]): string[] {
  return replies.flatMap((reply, i) => (reply.result?.isError || reply.error ? [`${calls[i]![0]} ${JSON.stringify(calls[i]![1])}`] : []));
}

// The first text block of a reply (what the model reads).
export const replyText = (reply: Reply) => reply.result?.content[0]?.text ?? reply.error?.message ?? "";
