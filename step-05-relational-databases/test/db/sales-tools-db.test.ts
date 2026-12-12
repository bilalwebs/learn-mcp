import { beforeAll, describe, expect, it } from "vitest";
import { QUESTION_IDS } from "../../src/sales-queries";
import { callToolAs } from "../helpers";
import { identityFor, pointAtTestDatabase, sql, testDb } from "./support";

// The three sales tools, called through the real MCP handler as a signed-in member of
// company org-alpha, against the real tables of the throwaway database. Company alpha
// holds the demo data, so the expected numbers are the demo company's.
describe.skipIf(!testDb)("the sales tools against a real database", () => {
  let alpha: ReturnType<typeof identityFor>;
  beforeAll(() => {
    alpha = identityFor(pointAtTestDatabase().orgs.alpha);
  });

  const answer = async (question: string, limit?: number) => {
    const reply = await callToolAs(alpha, "answer_business_question", limit === undefined ? { question } : { question, limit });
    expect(reply.result?.isError, JSON.stringify(reply)).toBeUndefined();
    return reply.result!.structuredContent as { question: string; rows: Record<string, string | number | null>[]; rowCount: number; truncated: boolean };
  };

  describe("describe_schema", () => {
    it("describes every table with columns, keys and this company's row counts", async () => {
      const reply = await callToolAs(alpha, "describe_schema", {});
      expect(reply.result?.isError).toBeUndefined();
      const tables = reply.result!.structuredContent.tables as {
        name: string;
        schema: string;
        rowsInYourCompany: number;
        columns: { name: string; type: string; nullable: boolean }[];
        constraints: { kind: string; definition: string }[];
      }[];
      expect(tables.map((t) => t.name)).toEqual(["customers", "categories", "products", "orders", "order_items", "flat_sales"]);
      const rows = Object.fromEntries(tables.map((t) => [t.name, t.rowsInYourCompany]));
      expect(rows).toEqual({ customers: 3, categories: 3, products: 4, orders: 8, order_items: 13, flat_sales: 12 });
      for (const t of tables) {
        const orgId = t.columns.find((c) => c.name === "org_id");
        expect(orgId, t.name).toMatchObject({ nullable: false });
      }
      const items = tables.find((t) => t.name === "order_items")!;
      expect(items.constraints.filter((c) => c.kind === "foreign key")).toHaveLength(2);
      expect(items.constraints.find((c) => c.kind === "primary key")?.definition).toBe("PRIMARY KEY (org_id, order_id, line_no)");
      expect(items.columns.map((c) => c.name)).toEqual(["org_id", "order_id", "line_no", "product_id", "quantity", "unit_price"]);
    });

    it("describes one table when asked", async () => {
      const reply = await callToolAs(alpha, "describe_schema", { table: "products" });
      const tables = reply.result!.structuredContent.tables as { name: string; rowsInYourCompany: number }[];
      expect(tables).toHaveLength(1);
      expect(tables[0]).toMatchObject({ name: "products", rowsInYourCompany: 4 });
    });

    it("also describes the flat spreadsheet table, which has no keys", async () => {
      const reply = await callToolAs(alpha, "describe_schema", { table: "flat_sales" });
      const [t] = reply.result!.structuredContent.tables as { schema: string; constraints: unknown[] }[];
      expect(t.schema).toBe("staging");
      expect(t.constraints).toEqual([]);
    });
  });

  describe("answer_business_question", () => {
    it("answers all ten questions without an error and with rows", async () => {
      expect(QUESTION_IDS).toHaveLength(10);
      for (const id of QUESTION_IDS) {
        const result = await answer(id);
        expect(result.rowCount, id).toBeGreaterThan(0);
        expect(result.question).toBe(id);
      }
    });

    it("monthly_revenue: eight months, January first", async () => {
      const { rows } = await answer("monthly_revenue");
      expect(rows).toHaveLength(8);
      expect(rows[0]).toEqual({ month: "2026-01", orders: 1, revenue: 122 });
      expect(rows.reduce((sum, r) => sum + (r.revenue as number), 0)).toBeCloseTo(1342.2, 2);
    });

    it("top_products: the copy paper first, and the limit cuts the list", async () => {
      const { rows } = await answer("top_products", 2);
      expect(rows).toHaveLength(2);
      expect(rows[0]).toEqual({ product_name: "A4 Copy Paper (500 sheets)", category_name: "Paper", units_sold: 175, revenue: 814.5 });
      expect((await answer("top_products")).rows).toHaveLength(4); // default 5, only four products
    });

    it("best_customers, revenue_by_category, revenue_by_city and average_order_value", async () => {
      expect((await answer("best_customers", 1)).rows[0]).toEqual({ customer_name: "Bilal Traders", customer_city: "Karachi", orders: 3, revenue: 753 });
      expect((await answer("revenue_by_category")).rows[0]).toEqual({ category_name: "Paper", units_sold: 175, revenue: 814.5 });
      expect((await answer("revenue_by_city")).rows[0]).toEqual({ customer_city: "Karachi", customers: 1, revenue: 753 });
      expect((await answer("average_order_value")).rows[0]).toEqual({ orders: 8, revenue: 1342.2, average_order_value: 167.78 });
    });

    it("price_changes: only the copy paper, sold at 4.50 and 4.80 against a catalog price of 4.80", async () => {
      const { rows } = await answer("price_changes");
      expect(rows).toEqual([
        { product_name: "A4 Copy Paper (500 sheets)", catalog_price: 4.8, lowest_price_paid: 4.5, highest_price_paid: 4.8, order_lines: 5 },
      ]);
    });

    it("orders_per_customer, slowest_products and recent_orders", async () => {
      expect((await answer("orders_per_customer")).rows[0]).toEqual({ customer_name: "Amina Khan", orders: 3, revenue: 284.5 });
      expect((await answer("slowest_products", 1)).rows[0]).toMatchObject({ product_name: "Stapler (heavy duty)", units_sold: 13 });
      expect((await answer("recent_orders", 3)).rows[0]).toEqual({ order_id: "1008", ordered_at: "2026-11-20 15:10", customer_name: "Bilal Traders", lines: 1, total: 288 });
    });

    it("gives the same answer twice: it only reads", async () => {
      expect(await answer("top_products")).toEqual(await answer("top_products"));
    });
  });

  describe("compare_designs", () => {
    const compare = async (question: string) => {
      const reply = await callToolAs(alpha, "compare_designs", { question });
      expect(reply.result?.isError, JSON.stringify(reply)).toBeUndefined();
      return reply.result!.structuredContent as {
        flat: { label: string; value: number }[];
        normalized: { label: string; value: number }[];
        findings: {
          rowsInFlat: number;
          rowsInNormalized: number;
          labelsOnlyInFlat: string[];
          labelsOnlyInNormalized: string[];
          totalFlat: number;
          totalNormalized: number;
          difference: number;
        };
        whyTheyDiffer: string;
      };
    };

    it("revenue_by_category: the spreadsheet has misspelled and list categories, the tables do not", async () => {
      const r = await compare("revenue_by_category");
      expect(r.findings.rowsInFlat).toBe(5);
      expect(r.findings.rowsInNormalized).toBe(3);
      expect(r.findings.labelsOnlyInFlat.sort()).toEqual(["Stationery > Paper", "Writing, Office"]);
      expect(r.findings.labelsOnlyInNormalized).toEqual([]);
    });

    it("totals differ by exactly the two-products-in-one-cell row: 1300.50 against 1342.20", async () => {
      const r = await compare("revenue_by_product");
      expect(r.findings.totalFlat).toBe(1300.5);
      expect(r.findings.totalNormalized).toBe(1342.2);
      // The flat row says 6 x 5.00 = 30.00; split into two lines it is 6 x 3.20 + 6 x 8.75 = 71.70.
      expect(r.findings.difference).toBe(-41.7);
      expect(r.findings.labelsOnlyInFlat).toEqual(["Gel Pen (blue, box of 12), Desk Organizer"]);
    });

    it("revenue_by_customer: one customer in two cities appears twice in the spreadsheet", async () => {
      const r = await compare("revenue_by_customer");
      expect(r.findings.rowsInFlat).toBe(4);
      expect(r.findings.rowsInNormalized).toBe(3);
      expect(r.flat.filter((row) => row.label.startsWith("Amina Khan"))).toHaveLength(2);
      expect(r.normalized.filter((row) => row.label.startsWith("Amina Khan"))).toHaveLength(1);
    });

    it("customers_by_city: the spreadsheet counts four customers, there are three", async () => {
      const r = await compare("customers_by_city");
      expect(r.findings.totalFlat).toBe(4);
      expect(r.findings.totalNormalized).toBe(3);
    });

    it("explains why, in words", async () => {
      for (const id of ["revenue_by_category", "revenue_by_customer", "revenue_by_product", "customers_by_city"]) {
        expect((await compare(id)).whyTheyDiffer.length, id).toBeGreaterThan(40);
      }
    });
  });

  it("changed nothing: the row counts are the same after all the tool calls", async () => {
    const [counts] = await sql<Record<string, number>>(
      `SELECT (SELECT count(*)::int FROM public.customers WHERE org_id = $1) AS customers,
              (SELECT count(*)::int FROM public.products WHERE org_id = $1) AS products,
              (SELECT count(*)::int FROM public.orders WHERE org_id = $1) AS orders,
              (SELECT count(*)::int FROM public.order_items WHERE org_id = $1) AS order_items`,
      [alpha.orgId],
    );
    expect(counts).toEqual({ customers: 3, products: 4, orders: 8, order_items: 13 });
  });
});
