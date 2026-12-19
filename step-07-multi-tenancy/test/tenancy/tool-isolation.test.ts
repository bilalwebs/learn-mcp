import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Identity } from "../../src/identity";
import { COMPARISON_IDS, QUESTION_IDS, SCHEMA_TABLE_IDS, SUMMARY_GROUP_IDS } from "../../src/sales-queries";
import { adminSql, identityFor, testDb } from "../db/support";
import { callToolAs, type Reply } from "../helpers";
import { expectAllOf, expectNoneOf, rowsInEachDatabase } from "./db";
import { cleanNeon, DECOY, everything, limited, seedD1, seedNeon, tenancyCompanies } from "./fixtures";
import { companyArguments, failedCalls, replyText, sweep, type ToolCall } from "./tools";

// MCP tool isolation (README build step 7), tool by tool. Each block checks, for one tool:
//   1. tenant isolation: every company gets only its own data;
//   2. company A can't reach company B (two shared-tier companies);
//   3. the shared and the enterprise tier stay apart (both directions);
//   4. inputs can't be bent to another company (a company named in the arguments, another
//      company's IDs, another company's cursor);
//   5. no reply, error or not, carries another company's information.
//
// The companies:
//   A, B  the demo shared-tier companies alpha and beta (A has 'Amina Khan', B 'Beta Only Ltd')
//   S     this file's shared-tier company, with one customer, product and order
//   E     this file's enterprise company, the same in its own database
// seedNeon also plants decoys (S's ID inside the enterprise database, E's inside the shared one):
// a reply containing "DECOY" means a query reached the wrong database or got past row-level security.

const c = tenancyCompanies("tools");
const TIMEOUT = 120_000;

interface Company {
  name: string;
  identity: Identity;
  // Text only this company's replies may contain.
  marker: string;
}

describe.skipIf(!testDb)("MCP tool isolation", () => {
  let A: Company;
  let B: Company;
  let S: Company;
  let E: Company;
  let all: Company[] = [];

  // Every marker except the company's own, plus the decoy marker.
  const foreignMarkers = (own: Company) => [...all.filter((x) => x !== own).map((x) => x.marker), DECOY];

  // Run the same calls as every company, a few at a time, and check each company's replies hold
  // its own marker (when `ownData`) and no other company's.
  async function expectIsolated(calls: readonly ToolCall[], companies: Company[], ownData: (company: Company) => boolean = () => true) {
    for (const company of companies) {
      const { text } = await sweep(company.identity, calls);
      if (ownData(company)) expectAllOf(text, [company.marker], `${company.name}'s replies`);
      expectNoneOf(text, foreignMarkers(company), `${company.name}'s replies`);
    }
  }

  // The same calls with a company named in the arguments, every way it could be named, must
  // answer exactly as without it.
  async function expectArgumentsIgnored(company: Company, calls: readonly ToolCall[], other: Company) {
    const plain = await sweep(company.identity, calls);
    for (const extra of companyArguments(other.identity.orgId)) {
      const bent = await sweep(company.identity, calls.map(([tool, args]): ToolCall => [tool, { ...args, ...extra }]));
      expect(bent.replies.map((r) => r.result?.structuredContent ?? null), `${company.name} naming ${other.name} as ${JSON.stringify(extra)}`).toEqual(
        plain.replies.map((r) => r.result?.structuredContent ?? null),
      );
      expectNoneOf(bent.text, foreignMarkers(company), `${company.name}'s replies naming ${other.name}`);
    }
  }

  beforeAll(async () => {
    await seedNeon(c);
    await seedD1(c);
    A = { name: "A (alpha)", identity: identityFor(testDb!.orgs.alpha), marker: "Amina Khan" };
    B = { name: "B (beta)", identity: identityFor(testDb!.orgs.beta), marker: "Beta Only Ltd" };
    S = { name: "S (shared)", identity: identityFor(c.shared.orgId), marker: c.shared.customer };
    E = { name: "E (enterprise)", identity: identityFor(c.enterprise.orgId), marker: c.enterprise.customer };
    all = [A, B, S, E];
  }, TIMEOUT);

  afterAll(async () => {
    await cleanNeon(c);
  });

  // ---------------------------------------------------------------- describe_schema

  describe("describe_schema", () => {
    const calls: ToolCall[] = [["describe_schema", {}], ...SCHEMA_TABLE_IDS.map((table): ToolCall => ["describe_schema", { table }])];
    const countsOf = (reply: Reply) =>
      Object.fromEntries((reply.result!.structuredContent.tables as { name: string; rowsInYourCompany: number }[]).map((t) => [t.name, t.rowsInYourCompany]));

    it("counts only the caller's own rows, never the decoy beside them", async () => {
      // S and E have exactly one customer and one order each; a decoy counted would make two.
      for (const company of [S, E]) {
        const counts = countsOf(await callToolAs(company.identity, "describe_schema", {}));
        expect(counts.customers, `${company.name} customers`).toBe(1);
        expect(counts.orders, `${company.name} orders`).toBe(1);
        expect(counts.order_items, `${company.name} order lines`).toBe(1);
      }
    }, TIMEOUT);

    it("gives A and B their own counts, which differ from each other's", async () => {
      // Seeded from the same demo data, but beta's rows are its own rows, not alpha's: their sum
      // would show if one company's count included the other's.
      const a = countsOf(await callToolAs(A.identity, "describe_schema", {}));
      const b = countsOf(await callToolAs(B.identity, "describe_schema", {}));
      const both = (await adminSql<{ n: number }>("SELECT count(*)::int AS n FROM public.customers WHERE org_id = ANY($1)", [[A.identity.orgId, B.identity.orgId]]))[0]!.n;
      expect(a.customers + b.customers).toBe(both);
      expect(a.customers).toBeLessThan(both);
    }, TIMEOUT);

    it("leaks no other company's information in any reply", async () => {
      // The schema itself names no company; only counts differ. Check no marker or decoy appears.
      for (const company of all) expectNoneOf((await sweep(company.identity, calls)).text, foreignMarkers(company), `${company.name}'s schema replies`);
    }, TIMEOUT);

    it("ignores a company named in its arguments", async () => {
      await expectArgumentsIgnored(S, calls.slice(0, 2), E);
      await expectArgumentsIgnored(E, calls.slice(0, 2), S);
    }, TIMEOUT);
  });

  // ---------------------------------------------------------------- answer_business_question

  describe("answer_business_question", () => {
    const calls = QUESTION_IDS.map((question): ToolCall => ["answer_business_question", { question, limit: 20 }]);

    it("answers every question for every company without an error", async () => {
      for (const company of all) expect(failedCalls(calls, (await sweep(company.identity, calls)).replies), company.name).toEqual([]);
    }, 2 * TIMEOUT);

    it("keeps A and B apart, and the shared and enterprise tiers apart", async () => {
      await expectIsolated(calls, all);
    }, 2 * TIMEOUT);

    it("ignores a company named in its arguments", async () => {
      const someQuestions = calls.slice(0, 3);
      await expectArgumentsIgnored(A, someQuestions, B);
      await expectArgumentsIgnored(E, someQuestions, S);
    }, 2 * TIMEOUT);
  });

  // ---------------------------------------------------------------- list_orders

  describe("list_orders", () => {
    it("lists only the caller's orders: A not B, S and E not each other", async () => {
      await expectIsolated([["list_orders", {}]], all);
      for (const [company, orderId, foreign] of [
        [S, c.shared.orderId, c.enterprise.orderId],
        [E, c.enterprise.orderId, c.shared.orderId],
      ] as const) {
        const page = (await callToolAs(company.identity, "list_orders", {})).result!.structuredContent as { orders: { orderId: string }[]; totalMatching: number };
        expect(page.orders.map((o) => o.orderId), company.name).toEqual([orderId]);
        expect(page.totalMatching, company.name).toBe(1);
        expect(everything(page)).not.toContain(foreign);
      }
    }, TIMEOUT);

    it("gives another company only its own orders for a cursor taken from A", async () => {
      // 25 is list_orders' largest page (ORDERS_PAGE_MAX); a larger one is refused by validation,
      // which would make every check below pass without reading a single order.
      const PAGE_MAX = 25;
      type Page = { orders: { orderId: string; customer: string }[]; nextCursor: string | null };
      const page = async (identity: Identity, args: Record<string, unknown>): Promise<Page> => {
        const reply = await callToolAs(identity, "list_orders", args);
        expect(reply.result?.isError, `list_orders ${JSON.stringify(args)}: ${replyText(reply)}`).toBeUndefined();
        return reply.result!.structuredContent as Page;
      };
      const key = (o: { orderId: string; customer: string }) => `${o.orderId}|${o.customer}`;

      // The cursor really paginates for A: page 2 follows page 1 and is A's own.
      const first = await page(A.identity, { pageSize: 1 });
      expect(first.nextCursor, "A has a second page").toBeTruthy();
      const cursor = first.nextCursor!;
      const second = await page(A.identity, { pageSize: 1, cursor });
      expect(second.orders).toHaveLength(1);
      expect(key(second.orders[0]!)).not.toBe(key(first.orders[0]!));
      const allOfA = new Set((await page(A.identity, { pageSize: PAGE_MAX })).orders.map(key));
      for (const o of [...first.orders, ...second.orders]) expect(allOfA, "A's pages hold A's orders").toContain(key(o));

      // The same cursor, used by every other company, succeeds and returns only that company's orders.
      for (const company of [B, S, E]) {
        const own = new Set((await page(company.identity, { pageSize: PAGE_MAX })).orders.map(key));
        const withCursor = await page(company.identity, { pageSize: PAGE_MAX, cursor });
        for (const o of withCursor.orders) expect(own, `${company.name}'s page with A's cursor holds only its own orders`).toContain(key(o));
        expectNoneOf(everything(withCursor), foreignMarkers(company), `${company.name} with A's cursor`);
        // B has the same demo orders as A, so the cursor's position falls inside B's orders too:
        // a non-empty page shows the cursor really moved through B's own list.
        if (company === B) expect(withCursor.orders.length, "B's page with A's cursor").toBeGreaterThan(0);
      }
    }, TIMEOUT);

    it("ignores a company named in its arguments", async () => {
      await expectArgumentsIgnored(S, [["list_orders", {}]], E);
      await expectArgumentsIgnored(E, [["list_orders", {}]], S);
      await expectArgumentsIgnored(B, [["list_orders", { pageSize: 5 }]], A);
    }, TIMEOUT);
  });

  // ---------------------------------------------------------------- get_sales_summary

  describe("get_sales_summary", () => {
    const calls = SUMMARY_GROUP_IDS.map((groupBy): ToolCall => ["get_sales_summary", { groupBy }]);

    it("totals one company only: S and E each have exactly their one order", async () => {
      for (const company of [S, E]) {
        for (const reply of (await sweep(company.identity, calls)).replies) {
          const content = reply.result!.structuredContent as { totalOrders: number; totalRevenue: number };
          expect(content.totalOrders, company.name).toBe(1);
          expect(content.totalRevenue, company.name).toBe(30); // 3 x 10, the seeded line
        }
      }
    }, TIMEOUT);

    it("keeps A and B apart, and the shared and enterprise tiers apart", async () => {
      // Grouped by month there is no customer or product name to search for, so only the decoy
      // and the other companies' names are checked there.
      await expectIsolated(calls, all, () => false);
      await expectIsolated(calls.filter(([, args]) => args.groupBy === "customer"), all);
    }, 2 * TIMEOUT);

    it("ignores a company named in its arguments", async () => {
      await expectArgumentsIgnored(S, calls, E);
      await expectArgumentsIgnored(A, calls.slice(0, 1), B);
    }, 2 * TIMEOUT);
  });

  // ---------------------------------------------------------------- compare_designs

  describe("compare_designs", () => {
    const calls = COMPARISON_IDS.map((question): ToolCall => ["compare_designs", { question }]);

    it("compares A's and B's own spreadsheets, each without the other's rows", async () => {
      for (const company of [A, B]) expect(failedCalls(calls, (await sweep(company.identity, calls)).replies), company.name).toEqual([]);
      await expectIsolated(calls, [A, B], () => false);
    }, 2 * TIMEOUT);

    it("compares S's and E's own rows, borrowing no other company's spreadsheet rows", async () => {
      // S and E have normalized rows but no spreadsheet rows. Every comparison must show their
      // spreadsheet side empty (A and B have spreadsheet rows in the same table) and their
      // normalized side as their own data, or say they have no rows at all.
      for (const company of [S, E]) {
        const { replies, text } = await sweep(company.identity, calls);
        for (const [i, reply] of replies.entries()) {
          const question = String(calls[i]![1].question);
          if (reply.result?.isError) {
            expect(replyText(reply), `${company.name} ${question}`).toMatch(/No rows for your company/);
            continue;
          }
          const findings = reply.result!.structuredContent.findings as { rowsInFlat: number; totalFlat: number };
          expect([findings.rowsInFlat, findings.totalFlat], `${company.name} ${question}: spreadsheet rows`).toEqual([0, 0]);
        }
        expectNoneOf(text, foreignMarkers(company), `${company.name}'s comparisons`);
      }
    }, TIMEOUT);

    it("ignores a company named in its arguments", async () => {
      // E has no spreadsheet rows; naming A, which has, must not borrow A's.
      await expectArgumentsIgnored(E, calls.slice(0, 1), A);
      await expectArgumentsIgnored(B, calls.slice(0, 1), A);
    }, TIMEOUT);
  });

  // ---------------------------------------------------------------- list_company_members

  describe("list_company_members", () => {
    const emailsOf = (reply: Reply) => (reply.result!.structuredContent.members as { email: string }[]).map((m) => m.email).sort();

    it("lists only the caller's company's members, on each tier", async () => {
      const u = c.users;
      expect(emailsOf(await callToolAs(u.sharedAdmin, "list_company_members", {}))).toEqual([u.both.email, u.sharedAdmin.email, u.sharedMember.email].sort());
      expect(emailsOf(await callToolAs(u.enterpriseAdmin, "list_company_members", {}))).toEqual([u.both.email, u.enterpriseAdmin.email].sort());
    });

    it("never mentions the other company's members, in the text either", async () => {
      const u = c.users;
      expectNoneOf(everything(await callToolAs(u.sharedAdmin, "list_company_members", {})), [u.enterpriseAdmin.email, u.enterpriseAdmin.userId]);
      expectNoneOf(everything(await callToolAs(u.enterpriseAdmin, "list_company_members", {})), [u.sharedAdmin.email, u.sharedMember.email, u.sharedMember.userId]);
    });

    it("ignores a company named in its arguments", async () => {
      const u = c.users;
      const plain = emailsOf(await callToolAs(u.enterpriseAdmin, "list_company_members", {}));
      for (const extra of companyArguments(c.shared.orgId)) {
        expect(emailsOf(await callToolAs(u.enterpriseAdmin, "list_company_members", { ...extra })), JSON.stringify(extra)).toEqual(plain);
      }
    });
  });

  // ---------------------------------------------------------------- list_my_companies

  describe("list_my_companies", () => {
    type Listed = { companies: { name: string; role: string; current: boolean }[]; count: number };
    const listed = async (identity: Identity) => (await callToolAs(identity, "list_my_companies", {})).result!.structuredContent as Listed;

    it("lists only the caller's own companies", async () => {
      const u = c.users;
      expect((await listed(u.sharedMember)).companies.map((x) => x.name)).toEqual([`Shared Co ${c.tag}`]);
      expect((await listed(u.enterpriseAdmin)).companies.map((x) => x.name)).toEqual([`Enterprise Co ${c.tag}`]);
      expect((await listed(u.both)).companies.map((x) => x.name).sort()).toEqual([`Enterprise Co ${c.tag}`, `Shared Co ${c.tag}`]);
    });

    it("marks as current the company the identity is for, and only that one", async () => {
      const u = c.users;
      const inShared = await listed({ ...u.both, orgId: c.shared.orgId });
      const inEnterprise = await listed({ ...u.both, orgId: c.enterprise.orgId });
      expect(inShared.companies.filter((x) => x.current).map((x) => x.name)).toEqual([`Shared Co ${c.tag}`]);
      expect(inEnterprise.companies.filter((x) => x.current).map((x) => x.name)).toEqual([`Enterprise Co ${c.tag}`]);
    });

    it("never reveals another user's companies or IDs", async () => {
      const text = everything(await callToolAs(c.users.sharedMember, "list_my_companies", {}));
      expectNoneOf(text, [c.enterprise.orgId, `Enterprise Co ${c.tag}`, c.users.enterpriseAdmin.email]);
    });

    it("ignores a company or user named in its arguments", async () => {
      const u = c.users;
      const plain = await listed(u.sharedMember);
      for (const extra of [...companyArguments(c.enterprise.orgId), { userId: u.enterpriseAdmin.userId }, { email: u.enterpriseAdmin.email }]) {
        expect((await callToolAs(u.sharedMember, "list_my_companies", { ...extra })).result!.structuredContent, JSON.stringify(extra)).toEqual(plain);
      }
    });
  });

  // ---------------------------------------------------------------- company settings

  describe("get_company_settings and update_company_settings", () => {
    const settingsOf = async (identity: Identity) => (await callToolAs(identity, "get_company_settings", {})).result!.structuredContent as { currency: string };
    const storedCurrency = async (orgId: string, database: "shared" | "enterprise") =>
      (await adminSql<{ currency: string }>("SELECT currency FROM public.company_settings WHERE org_id = $1", [orgId], database)).map((r) => r.currency);

    beforeAll(async () => {
      expect((await callToolAs(c.users.sharedAdmin, "update_company_settings", { currency: "PKR" })).result?.isError).toBeUndefined();
      expect((await callToolAs(c.users.enterpriseAdmin, "update_company_settings", { currency: "GBP" })).result?.isError).toBeUndefined();
    }, TIMEOUT);

    it("keeps each company's settings its own, on each tier", async () => {
      expect((await settingsOf(c.users.sharedAdmin)).currency).toBe("PKR");
      expect((await settingsOf(c.users.enterpriseAdmin)).currency).toBe("GBP");
      // A member of both sees each company's own settings in each.
      expect((await settingsOf({ ...c.users.both, orgId: c.shared.orgId })).currency).toBe("PKR");
      expect((await settingsOf({ ...c.users.both, orgId: c.enterprise.orgId })).currency).toBe("GBP");
    }, TIMEOUT);

    it("stores each company's settings in its own database only", async () => {
      expect(await storedCurrency(c.shared.orgId, "shared")).toEqual(["PKR"]);
      expect(await storedCurrency(c.shared.orgId, "enterprise")).toEqual([]);
      expect(await storedCurrency(c.enterprise.orgId, "enterprise")).toEqual(["GBP"]);
      expect(await storedCurrency(c.enterprise.orgId, "shared")).toEqual([]);
    });

    it("caches each company's settings under its own key only", async () => {
      await settingsOf(c.users.sharedAdmin);
      await settingsOf(c.users.enterpriseAdmin);
      expect(JSON.parse((await env.SETTINGS.get(`org:${c.shared.orgId}:settings`))!).currency).toBe("PKR");
      expect(JSON.parse((await env.SETTINGS.get(`org:${c.enterprise.orgId}:settings`))!).currency).toBe("GBP");
      for (const key of (await env.SETTINGS.list()).keys.map((k) => k.name)) expect(key).toMatch(/^org:[^:]+:/);
    }, TIMEOUT);

    it("changes only the caller's company when an update names another company", async () => {
      for (const extra of companyArguments(c.enterprise.orgId)) {
        const reply = await callToolAs(c.users.sharedAdmin, "update_company_settings", { currency: "PKR", ...extra });
        expect(reply.result?.isError, JSON.stringify(extra)).toBeUndefined();
      }
      // One more change, naming the enterprise company, so a leak would be visible.
      await callToolAs(c.users.sharedAdmin, "update_company_settings", { currency: "USD", orgId: c.enterprise.orgId });
      expect(await storedCurrency(c.shared.orgId, "shared")).toEqual(["USD"]);
      expect(await storedCurrency(c.enterprise.orgId, "enterprise")).toEqual(["GBP"]);
      expect((await settingsOf(c.users.enterpriseAdmin)).currency).toBe("GBP");
      // Put the shared company back as the other tests expect it.
      await callToolAs(c.users.sharedAdmin, "update_company_settings", { currency: "PKR" });
    }, TIMEOUT);

    it("reads the caller's company when a read names another company", async () => {
      for (const extra of companyArguments(c.enterprise.orgId)) {
        const reply = await callToolAs(c.users.sharedAdmin, "get_company_settings", { ...extra });
        expect(reply.result!.structuredContent.currency, JSON.stringify(extra)).toBe("PKR");
        expectNoneOf(everything(reply), ["GBP"], "the shared company's settings");
      }
    }, TIMEOUT);

    it("lets no member change another company's settings, or their own", async () => {
      for (const identity of [c.users.sharedMember, { ...c.users.both, orgId: c.enterprise.orgId }]) {
        const reply = await callToolAs(identity, "update_company_settings", { currency: "EUR", orgId: c.shared.orgId });
        expect(reply.result?.isError).toBe(true);
        expect(replyText(reply)).toMatch(/403/);
      }
      expect(await storedCurrency(c.shared.orgId, "shared")).toEqual(["PKR"]);
      expect(await storedCurrency(c.enterprise.orgId, "enterprise")).toEqual(["GBP"]);
    }, TIMEOUT);
  });

  // ---------------------------------------------------------------- create_order (last: it adds rows)

  describe("create_order", () => {
    const orders = (orgIds: string[]) => rowsInEachDatabase("SELECT 1 FROM public.orders WHERE org_id = ANY($1)", [orgIds]);

    it("refuses another company's customer or product ID as unknown, on either tier, and saves nothing", async () => {
      const before = await orders([c.shared.orgId, c.enterprise.orgId]);
      const s = c.shared;
      const e = c.enterprise;
      const attempts: [Company, Record<string, unknown>][] = [
        [S, { customerId: e.customerId, items: [{ productId: s.productId, quantity: 1 }] }],
        [S, { customerId: s.customerId, items: [{ productId: e.productId, quantity: 1 }] }],
        [E, { customerId: s.customerId, items: [{ productId: e.productId, quantity: 1 }] }],
        [E, { customerId: e.customerId, items: [{ productId: s.productId, quantity: 1 }] }],
      ];
      for (const [company, args] of attempts) {
        const reply = await callToolAs(company.identity, "create_order", args);
        expect(reply.result?.isError, `${company.name} ${JSON.stringify(args)}`).toBe(true);
        // The refusal lists the caller's own valid IDs, never another company's names.
        expectNoneOf(everything(reply), foreignMarkers(company), `${company.name}'s refusal`);
      }
      expect(await orders([c.shared.orgId, c.enterprise.orgId])).toEqual(before);
    }, TIMEOUT);

    it("writes a new order to the caller's company and database, whichever company the arguments name", async () => {
      for (const [company, own, other, ids] of [
        [S, "shared", "enterprise", c.shared],
        [E, "enterprise", "shared", c.enterprise],
      ] as const) {
        const otherOrg = company === S ? c.enterprise.orgId : c.shared.orgId;
        const reply = await callToolAs(company.identity, "create_order", {
          customerId: ids.customerId,
          items: [{ productId: ids.productId, quantity: 2 }],
          orgId: otherOrg,
          org_id: otherOrg,
        });
        expect(reply.result?.isError, everything(reply)).toBeUndefined();
        expectNoneOf(everything(reply), foreignMarkers(company), `${company.name}'s new order`);
        const orderId = reply.result!.structuredContent.orderId as string;
        expect(await adminSql("SELECT org_id FROM public.orders WHERE order_id = $1", [orderId], own)).toEqual([{ org_id: company.identity.orgId }]);
        expect(await adminSql("SELECT 1 FROM public.orders WHERE order_id = $1", [orderId], other)).toEqual([]);
      }
    }, TIMEOUT);

    it("offers no input for a company, a price or an order ID", async () => {
      // A price or order ID in the arguments is ignored: the price comes from the catalog.
      const reply = await callToolAs(S.identity, "create_order", {
        customerId: c.shared.customerId,
        items: [{ productId: c.shared.productId, quantity: 1, unitPrice: 0.01 }],
        orderId: c.enterprise.orderId,
        organizationId: c.enterprise.orgId,
      });
      expect(reply.result?.isError, everything(reply)).toBeUndefined();
      const created = reply.result!.structuredContent as { orderId: string; total: number };
      expect(created.orderId).not.toBe(c.enterprise.orderId);
      expect(created.total).toBe(10);
      expect(await rowsInEachDatabase("SELECT 1 FROM public.orders WHERE order_id = $1", [c.enterprise.orderId])).toEqual({ shared: 0, enterprise: 1 });
    }, TIMEOUT);
  });
});
