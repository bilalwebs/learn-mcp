import { beforeAll, describe, expect, it } from "vitest";
import { callToolAs } from "../helpers";
import { identityFor, pointAtTestDatabase, sql, testDb } from "./support";

// get_sales_summary against the real tables of the throwaway database. Company alpha
// holds the demo data: 8 orders in 8 different months, 3 customers, 4 products.
type Row = Record<string, string | number | null>;
interface Summary {
  groupBy: string;
  title: string;
  rows: Row[];
  rowCount: number;
  moreRowsExist: boolean;
  totalOrders: number;
  totalRevenue: number;
}

describe.skipIf(!testDb)("get_sales_summary against a real database", () => {
  let orgs: NonNullable<typeof testDb>["orgs"];
  beforeAll(() => {
    orgs = pointAtTestDatabase().orgs;
  });

  const summary = async (org: string, args: Record<string, unknown>): Promise<Summary> => {
    const reply = await callToolAs(identityFor(org), "get_sales_summary", args);
    expect(reply.result?.isError, JSON.stringify(reply)).toBeUndefined();
    return reply.result!.structuredContent as unknown as Summary;
  };
  // The named question the summary is built on, asked directly.
  const question = async (org: string, name: string, limit?: number): Promise<Row[]> => {
    const reply = await callToolAs(identityFor(org), "answer_business_question", limit === undefined ? { question: name } : { question: name, limit });
    return reply.result!.structuredContent.rows as Row[];
  };

  it("groups by month: one row per month, oldest first, the same rows as the named question", async () => {
    const result = await summary(orgs.alpha, { groupBy: "month" });
    expect(result.rows.map((r) => r.month)).toEqual(["2026-01", "2026-02", "2026-03", "2026-04", "2026-06", "2026-08", "2026-10", "2026-11"]);
    expect(result.rows).toEqual(await question(orgs.alpha, "monthly_revenue"));
    expect(result.moreRowsExist).toBe(false);
  });

  it("gives company totals that agree with the rows and with the order lines", async () => {
    const result = await summary(orgs.alpha, { groupBy: "month" });
    const monthsRevenue = Math.round(result.rows.reduce((s, r) => s + Number(r.revenue), 0) * 100) / 100;
    const [truth] = await sql<{ revenue: number; orders: number }>(
      `SELECT round(sum(quantity * unit_price), 2)::float8 AS revenue, count(DISTINCT order_id)::int AS orders
       FROM public.order_items WHERE org_id = $1`,
      [orgs.alpha],
    );
    expect(result.totalRevenue).toBe(truth!.revenue);
    expect(result.totalOrders).toBe(truth!.orders);
    expect(monthsRevenue).toBe(truth!.revenue);
  });

  it("groups by product, honours the limit and says when more exist", async () => {
    const top2 = await summary(orgs.alpha, { groupBy: "product", limit: 2 });
    expect(top2.rowCount).toBe(2);
    expect(top2.moreRowsExist).toBe(true);
    expect(top2.rows).toEqual(await question(orgs.alpha, "top_products", 2));
    // The totals cover the whole company, not just the rows shown.
    expect(top2.totalRevenue).toBeGreaterThan(top2.rows.reduce((s, r) => s + Number(r.revenue), 0));
  });

  it("says no more rows exist when the limit covers them all", async () => {
    const all = await summary(orgs.alpha, { groupBy: "product", limit: 4 });
    expect(all.rowCount).toBe(4);
    expect(all.moreRowsExist).toBe(false);
  });

  it("groups by customer with the default limit", async () => {
    const result = await summary(orgs.alpha, { groupBy: "customer" });
    expect(result.rowCount).toBe(3);
    expect(result.moreRowsExist).toBe(false);
    expect(result.rows).toEqual(await question(orgs.alpha, "best_customers", 5));
  });

  it("ignores the limit for months", async () => {
    const result = await summary(orgs.alpha, { groupBy: "month", limit: 2 });
    expect(result.rowCount).toBe(8);
  });

  it("agrees with list_orders about the company's totals", async () => {
    const orders = await callToolAs(identityFor(orgs.alpha), "list_orders", {});
    const page = orders.result!.structuredContent as unknown as { totalMatching: number; totalRevenue: number };
    const result = await summary(orgs.alpha, { groupBy: "customer" });
    expect(result.totalOrders).toBe(page.totalMatching);
    expect(result.totalRevenue).toBe(page.totalRevenue);
  });

  it("shows each company only its own customers", async () => {
    const alpha = await summary(orgs.alpha, { groupBy: "customer" });
    const beta = await summary(orgs.beta, { groupBy: "customer" });
    // The test setup renamed beta's first customer so a leak is visible.
    expect(beta.rows.map((r) => r.customer_name)).toContain("Beta Only Ltd");
    expect(alpha.rows.map((r) => r.customer_name)).not.toContain("Beta Only Ltd");
  });

  it("gives a company with no data empty totals and a hint, not an error", async () => {
    const reply = await callToolAs(identityFor(orgs.empty), "get_sales_summary", { groupBy: "month" });
    expect(reply.result?.isError).toBeUndefined();
    expect(reply.result!.structuredContent).toMatchObject({ rows: [], rowCount: 0, totalOrders: 0, totalRevenue: 0, moreRowsExist: false });
    expect(reply.result!.content[0]!.text).toContain("No rows for your company");
  });
});
