import { beforeAll, describe, expect, it } from "vitest";
import { callToolAs } from "../helpers";
import { identityFor, pointAtTestDatabase, sql, testDb } from "./support";

// list_orders, called through the real MCP handler against the throwaway database.
// Company alpha holds the demo data: eight orders, 1001 (January 12) to 1008 (November 20),
// so newest first is 1008, 1007, ... 1001.
interface Page {
  orders: { orderId: string; orderedAt: string; customer: string; lines: number; total: number }[];
  returned: number;
  totalMatching: number;
  totalRevenue: number;
  nextCursor: string | null;
}

describe.skipIf(!testDb)("list_orders against a real database", () => {
  let orgs: NonNullable<typeof testDb>["orgs"];
  beforeAll(() => {
    orgs = pointAtTestDatabase().orgs;
  });

  const list = async (org: string, args: Record<string, unknown> = {}): Promise<Page> => {
    const reply = await callToolAs(identityFor(org), "list_orders", args);
    expect(reply.result?.isError, JSON.stringify(reply)).toBeUndefined();
    return reply.result!.structuredContent as unknown as Page;
  };
  const ids = (page: Page) => page.orders.map((o) => o.orderId);

  describe("paging", () => {
    it("returns every order, newest first, when they fit on one page", async () => {
      const page = await list(orgs.alpha);
      expect(ids(page)).toEqual(["1008", "1007", "1006", "1005", "1004", "1003", "1002", "1001"]);
      expect(page.returned).toBe(8);
      expect(page.totalMatching).toBe(8);
      expect(page.nextCursor).toBeNull();
    });

    it("pages through all orders with the cursor: no order twice, none missed", async () => {
      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const page: Page = await list(orgs.alpha, cursor ? { pageSize: 3, cursor } : { pageSize: 3 });
        expect(page.totalMatching).toBe(8);
        seen.push(...ids(page));
        cursor = page.nextCursor;
        pages++;
      } while (cursor && pages < 10);
      expect(pages).toBe(3);
      expect(seen).toEqual(["1008", "1007", "1006", "1005", "1004", "1003", "1002", "1001"]);
    });

    it("has no next page when the last page is exactly full", async () => {
      const first = await list(orgs.alpha, { pageSize: 4 });
      expect(ids(first)).toEqual(["1008", "1007", "1006", "1005"]);
      expect(first.nextCursor).not.toBeNull();
      const second = await list(orgs.alpha, { pageSize: 4, cursor: first.nextCursor! });
      expect(ids(second)).toEqual(["1004", "1003", "1002", "1001"]);
      expect(second.nextCursor).toBeNull();
    });

    it("ends cleanly on the last page, with no next cursor", async () => {
      const last = await list(orgs.alpha, { pageSize: 7 });
      expect(last.nextCursor).not.toBeNull();
      const after = await list(orgs.alpha, { pageSize: 7, cursor: last.nextCursor! });
      expect(ids(after)).toEqual(["1001"]);
      expect(after.nextCursor).toBeNull();
    });
  });

  describe("the rows", () => {
    it("reports the customer, the number of lines and the total of each order", async () => {
      const page = await list(orgs.alpha);
      const order1004 = page.orders.find((o) => o.orderId === "1004")!;
      expect(order1004).toEqual({ orderId: "1004", orderedAt: "2026-04-22 16:30", customer: "Sana Retail", lines: 2, total: 233 });
    });

    it("totals agree with the order lines in the database", async () => {
      const [truth] = await sql<{ revenue: number }>(
        "SELECT round(sum(quantity * unit_price), 2)::float8 AS revenue FROM public.order_items WHERE org_id = $1",
        [orgs.alpha],
      );
      const page = await list(orgs.alpha);
      expect(page.totalRevenue).toBe(truth!.revenue);
      expect(Math.round(page.orders.reduce((s, o) => s + o.total, 0) * 100) / 100).toBe(truth!.revenue);
    });
  });

  describe("filters", () => {
    it("filters by customer name, ignoring case and matching part of the name", async () => {
      const page = await list(orgs.alpha, { customer: "AMINA" });
      expect(ids(page)).toEqual(["1007", "1003", "1001"]);
      expect(page.totalMatching).toBe(3);
      expect(page.totalRevenue).toBe(284.5);
    });

    it("filters by a date range with both days included", async () => {
      const page = await list(orgs.alpha, { fromDate: "2026-03-18", toDate: "2026-06-09" });
      expect(ids(page)).toEqual(["1005", "1004", "1003"]);
    });

    it("accepts a range with only one end", async () => {
      expect(ids(await list(orgs.alpha, { fromDate: "2026-10-01" }))).toEqual(["1008", "1007"]);
      expect(ids(await list(orgs.alpha, { toDate: "2026-02-03" }))).toEqual(["1002", "1001"]);
    });

    it("filters by product and keeps the whole order", async () => {
      const page = await list(orgs.alpha, { product: "desk organizer" });
      expect(ids(page)).toEqual(["1007", "1006", "1004"]);
      // Order 1004 also has gel pens: the filter picks orders, it does not cut lines.
      expect(page.orders.find((o) => o.orderId === "1004")).toMatchObject({ lines: 2, total: 233 });
    });

    it("combines filters", async () => {
      const page = await list(orgs.alpha, { customer: "sana", product: "desk", fromDate: "2026-05-01" });
      expect(ids(page)).toEqual(["1006"]);
    });

    it("keeps the filters while paging", async () => {
      const first = await list(orgs.alpha, { customer: "amina", pageSize: 2 });
      expect(ids(first)).toEqual(["1007", "1003"]);
      expect(first.totalMatching).toBe(3);
      const second = await list(orgs.alpha, { customer: "amina", pageSize: 2, cursor: first.nextCursor! });
      expect(ids(second)).toEqual(["1001"]);
      expect(second.nextCursor).toBeNull();
    });

    it("says so when nothing matches", async () => {
      const reply = await callToolAs(identityFor(orgs.alpha), "list_orders", { customer: "nobody by that name" });
      const page = reply.result!.structuredContent as unknown as Page;
      expect(page).toMatchObject({ orders: [], returned: 0, totalMatching: 0, totalRevenue: 0, nextCursor: null });
      expect(reply.result!.content[0]!.text).toContain("No orders match");
    });

    it("treats % and _ as plain characters, not wildcards", async () => {
      expect(ids(await list(orgs.alpha, { customer: "%" }))).toEqual([]);
      expect(ids(await list(orgs.alpha, { customer: "_" }))).toEqual([]);
    });

    it("treats SQL typed into a filter as text and leaves the tables alone", async () => {
      // Count this company's orders only: other test files add orders for their own companies at the same time.
      const before = await sql<{ n: number }>("SELECT count(*)::int AS n FROM public.orders WHERE org_id = $1", [orgs.alpha]);
      const page = await list(orgs.alpha, { customer: "'; DROP TABLE public.orders; --", product: "' OR 1=1 --" });
      expect(ids(page)).toEqual([]);
      expect(await sql<{ n: number }>("SELECT count(*)::int AS n FROM public.orders WHERE org_id = $1", [orgs.alpha])).toEqual(before);
    });
  });

  describe("errors the model can recover from", () => {
    it("refuses a range whose start is after its end, and says how to fix it", async () => {
      const reply = await callToolAs(identityFor(orgs.alpha), "list_orders", { fromDate: "2026-12-01", toDate: "2026-01-01" });
      expect(reply.result?.isError).toBe(true);
      expect(reply.result!.content[0]!.text).toContain("fromDate is after toDate");
    });

    it.each([
      ["a cursor that is not one of ours", "AAAA"],
      ["a cursor made up by hand", btoa(JSON.stringify({ ts: "2026-01-01", id: "1" }))],
    ])("refuses %s and says to start again", async (_label, cursor) => {
      const reply = await callToolAs(identityFor(orgs.alpha), "list_orders", { cursor });
      expect(reply.result?.isError).toBe(true);
      expect(reply.result!.content[0]!.text).toContain("cursor is not valid");
    });
  });

  describe("companies", () => {
    it("shows each company only its own orders", async () => {
      const alpha = await list(orgs.alpha);
      const beta = await list(orgs.beta);
      // The test setup renamed beta's first customer so a leak is visible.
      const alphaCustomers = new Set(alpha.orders.map((o) => o.customer));
      const betaCustomers = new Set(beta.orders.map((o) => o.customer));
      expect(betaCustomers.has("Beta Only Ltd")).toBe(true);
      expect(alphaCustomers.has("Beta Only Ltd")).toBe(false);
    });

    it("gives a company with no data an empty page", async () => {
      const page = await list(orgs.empty);
      expect(page).toMatchObject({ orders: [], returned: 0, totalMatching: 0, totalRevenue: 0, nextCursor: null });
    });

    it("cannot be pointed at another company through a cursor", async () => {
      // A cursor holds a position only. Beta using alpha's cursor still sees only beta's orders.
      const alphaFirst = await list(orgs.alpha, { pageSize: 2 });
      const beta = await list(orgs.beta, { pageSize: 2, cursor: alphaFirst.nextCursor! });
      const betaAll = await list(orgs.beta);
      for (const order of beta.orders) expect(betaAll.orders.map((o) => o.orderId)).toContain(order.orderId);
      expect(beta.totalMatching).toBe(betaAll.totalMatching);
    });
  });
});
