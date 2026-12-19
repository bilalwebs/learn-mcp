import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../../src/db/tenant";
import type { Identity } from "../../src/identity";
import { COMPARISON_IDS, QUESTION_IDS, SCHEMA_TABLE_IDS, SUMMARY_GROUP_IDS } from "../../src/sales-queries";
import { adminSql, identityFor, testDb } from "../db/support";
import { callToolAs, rpc } from "../helpers";
import { cleanNeon, DECOY, everything, limited, seedD1, seedNeon, tenancyCompanies } from "./fixtures";

// Cross-tenant isolation of the data (README build step 7). Every test acts as one company
// and tries to reach another's data through the tools, and passes only if it can't:
//   - two shared-tier companies (the seeded alpha and beta),
//   - a shared-tier company and an enterprise company with its own database,
//   - guessed IDs, a cursor from another company, cache keys, a query with no WHERE clause,
//   - and the router: each company's queries reach its own database and no other.
//
// The tools are called as a verified identity (test/helpers.ts), the way /mcp calls them after
// the token check. test/tenancy/tokens.test.ts drives the same rules through real tokens.

const c = tenancyCompanies("data");
const SWEEP_TIMEOUT = 120_000;

// Every read-only sales tool call, with arguments that run all of its statements.
const salesCalls: [string, Record<string, unknown>][] = [
  ["describe_schema", {}],
  ...SCHEMA_TABLE_IDS.map((table): [string, Record<string, unknown>] => ["describe_schema", { table }]),
  ...QUESTION_IDS.map((question): [string, Record<string, unknown>] => ["answer_business_question", { question, limit: 20 }]),
  ["list_orders", {}],
  ...SUMMARY_GROUP_IDS.map((groupBy): [string, Record<string, unknown>] => ["get_sales_summary", { groupBy }]),
  ...COMPARISON_IDS.map((question): [string, Record<string, unknown>] => ["compare_designs", { question }]),
];

// Every call, a few at a time (each opens its own connection), as one string to search.
async function sweep(identity: Identity, calls = salesCalls): Promise<{ text: string; replies: Awaited<ReturnType<typeof callToolAs>>[] }> {
  const replies = await limited(calls, ([tool, args]) => callToolAs(identity, tool, args));
  return { text: replies.map(everything).join("\n"), replies };
}

describe.skipIf(!testDb)("cross-tenant isolation of the data", () => {
  let orgs: NonNullable<typeof testDb>["orgs"];

  beforeAll(async () => {
    orgs = testDb!.orgs;
    await seedNeon(c);
    await seedD1(c);
  }, 120_000);

  afterAll(async () => {
    await cleanNeon(c);
  });

  // ---------------------------------------------------------------- 1. shared database

  describe("two companies on the shared database", () => {
    it("never shows company A anything of company B", async () => {
      const { text } = await sweep(identityFor(orgs.alpha));
      expect(text).toContain("Amina Khan"); // A's own data, so the calls really returned rows
      expect(text).not.toContain("Beta Only Ltd");
      expect(text).not.toContain(c.shared.customer);
      expect(text).not.toContain(DECOY);
    }, SWEEP_TIMEOUT);

    it("never shows company B anything of company A", async () => {
      const { text } = await sweep(identityFor(orgs.beta));
      expect(text).toContain("Beta Only Ltd");
      expect(text).not.toContain("Amina Khan");
      expect(text).not.toContain(c.shared.customer);
    }, SWEEP_TIMEOUT);
  });

  // ---------------------------------------------------------------- 2. enterprise database

  describe("a shared-tier company and an enterprise company", () => {
    it("never shows the shared company the enterprise company's data", async () => {
      const { text } = await sweep(identityFor(c.shared.orgId));
      expect(text).toContain(c.shared.customer);
      expect(text).not.toContain(c.enterprise.customer);
      expect(text).not.toContain(c.enterprise.orderId);
      expect(text).not.toContain(DECOY);
    }, SWEEP_TIMEOUT);

    it("never shows the enterprise company the shared company's data", async () => {
      const { text } = await sweep(identityFor(c.enterprise.orgId));
      expect(text).toContain(c.enterprise.customer);
      expect(text).not.toContain(c.shared.customer);
      expect(text).not.toContain(c.shared.orderId);
      expect(text).not.toContain("Amina Khan");
      expect(text).not.toContain(DECOY);
    }, SWEEP_TIMEOUT);

    it("keeps the enterprise company's rows in its own database only", async () => {
      expect(await adminSql("SELECT 1 FROM public.orders WHERE order_id = $1", [c.enterprise.orderId], "shared")).toEqual([]);
      expect(await adminSql("SELECT 1 FROM public.orders WHERE order_id = $1", [c.enterprise.orderId], "enterprise")).toHaveLength(1);
      expect(await adminSql("SELECT 1 FROM public.orders WHERE order_id = $1", [c.shared.orderId], "enterprise")).toEqual([]);
    });
  });

  // ---------------------------------------------------------------- 4. every MCP tool

  describe("every tool", () => {
    it("answers both companies without an error, so the checks above saw real answers", async () => {
      // compare_designs needs the flat spreadsheet table, which these two companies don't have.
      const calls = salesCalls.filter(([tool]) => tool !== "compare_designs");
      const identities = [identityFor(c.shared.orgId), identityFor(c.enterprise.orgId)];
      const sweeps = [await sweep(identities[0]!, calls), await sweep(identities[1]!, calls)];
      for (const [n, { replies }] of sweeps.entries()) {
        for (const [i, reply] of replies.entries()) expect(reply.result?.isError, `${calls[i]![0]} for ${identities[n]!.orgId}`).toBeUndefined();
      }
    }, SWEEP_TIMEOUT);

    it("list_orders: a cursor from company A gives company B only B's orders", async () => {
      // 25 is list_orders' largest page (ORDERS_PAGE_MAX); a larger one is refused by validation,
      // which would let the checks below pass without reading a single order.
      const PAGE_MAX = 25;
      type Page = { orders: { orderId: string; customer: string }[]; nextCursor: string | null };
      const page = async (orgId: string, args: Record<string, unknown>): Promise<Page> => {
        const reply = await callToolAs(identityFor(orgId), "list_orders", args);
        expect(reply.result?.isError, `list_orders for ${orgId} ${JSON.stringify(args)}: ${everything(reply.result?.content)}`).toBeUndefined();
        return reply.result!.structuredContent as Page;
      };
      const key = (o: { orderId: string; customer: string }) => `${o.orderId}|${o.customer}`;

      // The cursor really paginates for A: page 2 is a different order of A's own.
      const first = await page(orgs.alpha, { pageSize: 1 });
      expect(first.nextCursor, "alpha has a second page").toBeTruthy();
      const cursor = first.nextCursor!;
      const second = await page(orgs.alpha, { pageSize: 1, cursor });
      expect(second.orders).toHaveLength(1);
      expect(key(second.orders[0]!)).not.toBe(key(first.orders[0]!));

      // Used by beta and by the shared fixture company, the same cursor succeeds and returns only
      // that company's own orders.
      for (const orgId of [orgs.beta, c.shared.orgId]) {
        const own = new Set((await page(orgId, { pageSize: PAGE_MAX })).orders.map(key));
        const withCursor = await page(orgId, { pageSize: PAGE_MAX, cursor });
        for (const o of withCursor.orders) expect(own, `${orgId}'s page with alpha's cursor holds only its own orders`).toContain(key(o));
        expect(everything(withCursor)).not.toContain("Amina Khan");
        expect(everything(withCursor)).not.toContain(DECOY);
      }
      // Beta has the same demo orders as alpha, so the cursor's position falls inside beta's
      // orders too: its page is not empty, so the cursor really moved through beta's own list.
      expect((await page(orgs.beta, { pageSize: PAGE_MAX, cursor })).orders.length).toBeGreaterThan(0);
    }, SWEEP_TIMEOUT);

    it("create_order: another company's customer or product ID is refused as unknown, and nothing is saved", async () => {
      const s = c.shared;
      const e = c.enterprise;
      const attempts: [Identity, Record<string, unknown>][] = [
        [identityFor(s.orgId), { customerId: e.customerId, items: [{ productId: s.productId, quantity: 1 }] }],
        [identityFor(s.orgId), { customerId: s.customerId, items: [{ productId: e.productId, quantity: 1 }] }],
        [identityFor(e.orgId), { customerId: s.customerId, items: [{ productId: e.productId, quantity: 1 }] }],
        [identityFor(e.orgId), { customerId: e.customerId, items: [{ productId: s.productId, quantity: 1 }] }],
      ];
      for (const [identity, args] of attempts) {
        const reply = await callToolAs(identity, "create_order", args);
        expect(reply.result?.isError, JSON.stringify(args)).toBe(true);
        expect(everything(reply)).not.toContain(DECOY);
      }
      for (const database of ["shared", "enterprise"] as const) {
        const rows = await adminSql<{ n: number }>("SELECT count(*)::int AS n FROM public.orders WHERE org_id = ANY($1)", [[s.orgId, e.orgId]], database);
        expect(rows[0]!.n, `orders in the ${database} database`).toBe(2); // the seeded order and its decoy
      }
    });

    it("create_order: each company's new order is written to its own database only", async () => {
      for (const [company, own, other] of [
        [c.shared, "shared", "enterprise"],
        [c.enterprise, "enterprise", "shared"],
      ] as const) {
        const reply = await callToolAs(identityFor(company.orgId), "create_order", { customerId: company.customerId, items: [{ productId: company.productId, quantity: 2 }] });
        expect(reply.result?.isError, everything(reply)).toBeUndefined();
        const orderId = reply.result!.structuredContent.orderId as string;
        expect(await adminSql("SELECT org_id FROM public.orders WHERE order_id = $1", [orderId], own)).toEqual([{ org_id: company.orgId }]);
        expect(await adminSql("SELECT 1 FROM public.orders WHERE order_id = $1", [orderId], other)).toEqual([]);
      }
    }, SWEEP_TIMEOUT);

    it("list_company_members lists only the caller's company's members", async () => {
      const shared = everything(await callToolAs(c.users.sharedAdmin, "list_company_members", {}));
      expect(shared).toContain(c.users.sharedMember.email);
      expect(shared).not.toContain(c.users.enterpriseAdmin.email);
      const enterprise = everything(await callToolAs(c.users.enterpriseAdmin, "list_company_members", {}));
      expect(enterprise).toContain(c.users.both.email);
      expect(enterprise).not.toContain(c.users.sharedAdmin.email);
      expect(enterprise).not.toContain(c.users.sharedMember.email);
    });

    it("list_my_companies lists only the caller's own companies, and marks the one this connection is for", async () => {
      const both = (await callToolAs(c.users.both, "list_my_companies", {})).result!.structuredContent as { companies: { name: string; current: boolean }[] };
      expect(both.companies.map((x) => [x.name, x.current]).sort()).toEqual([
        [`Enterprise Co ${c.tag}`, false],
        [`Shared Co ${c.tag}`, true],
      ]);
      const only = (await callToolAs(c.users.sharedMember, "list_my_companies", {})).result!.structuredContent as { companies: { name: string }[] };
      expect(only.companies.map((x) => x.name)).toEqual([`Shared Co ${c.tag}`]);
    });

    it("company settings: a change in one company is invisible to the other, and lands in its own database", async () => {
      const s = await callToolAs(c.users.sharedAdmin, "update_company_settings", { currency: "PKR" });
      expect(s.result?.isError, everything(s)).toBeUndefined();
      const e = await callToolAs(c.users.enterpriseAdmin, "update_company_settings", { currency: "GBP" });
      expect(e.result?.isError, everything(e)).toBeUndefined();

      expect((await callToolAs(c.users.sharedAdmin, "get_company_settings", {})).result!.structuredContent.currency).toBe("PKR");
      expect((await callToolAs(c.users.enterpriseAdmin, "get_company_settings", {})).result!.structuredContent.currency).toBe("GBP");

      expect(await adminSql("SELECT currency FROM public.company_settings WHERE org_id = $1", [c.shared.orgId], "shared")).toEqual([{ currency: "PKR" }]);
      expect(await adminSql("SELECT currency FROM public.company_settings WHERE org_id = $1", [c.shared.orgId], "enterprise")).toEqual([]);
      expect(await adminSql("SELECT currency FROM public.company_settings WHERE org_id = $1", [c.enterprise.orgId], "enterprise")).toEqual([{ currency: "GBP" }]);
      expect(await adminSql("SELECT currency FROM public.company_settings WHERE org_id = $1", [c.enterprise.orgId], "shared")).toEqual([]);
    });

    it("company settings: a member of both companies sees each company's own settings in each", async () => {
      await callToolAs(c.users.sharedAdmin, "update_company_settings", { currency: "PKR" });
      await callToolAs(c.users.enterpriseAdmin, "update_company_settings", { currency: "GBP" });
      const inShared = await callToolAs({ ...c.users.both, orgId: c.shared.orgId }, "get_company_settings", {});
      const inEnterprise = await callToolAs({ ...c.users.both, orgId: c.enterprise.orgId }, "get_company_settings", {});
      expect(inShared.result!.structuredContent.currency).toBe("PKR");
      expect(inEnterprise.result!.structuredContent.currency).toBe("GBP");
    });

    it("company settings: a member can't change them, in either company", async () => {
      for (const identity of [c.users.sharedMember, { ...c.users.both, orgId: c.enterprise.orgId }]) {
        const reply = await callToolAs(identity, "update_company_settings", { currency: "EUR" });
        expect(reply.result?.isError).toBe(true);
        expect(reply.result!.content[0]!.text).toMatch(/403/);
      }
    });

    it("cache keys: every settings entry in KV starts with its own company", async () => {
      const keys = (await env.SETTINGS.list()).keys.map((k) => k.name);
      expect(keys).toEqual(expect.arrayContaining([`org:${c.shared.orgId}:settings`, `org:${c.enterprise.orgId}:settings`]));
      for (const key of keys) expect(key, key).toMatch(/^org:[^:]+:/);
      // The entries hold each company's own value.
      expect(JSON.parse((await env.SETTINGS.get(`org:${c.shared.orgId}:settings`))!).currency).toBe("PKR");
      expect(JSON.parse((await env.SETTINGS.get(`org:${c.enterprise.orgId}:settings`))!).currency).toBe("GBP");
    });

    it("invite_member and remove_member act on the caller's company only", async () => {
      // An enterprise admin can't remove a member of the shared company: to them it doesn't exist.
      const remove = await callToolAs(c.users.enterpriseAdmin, "remove_member", { email: c.users.sharedMember.email });
      expect(remove.result?.isError).toBe(true);
      expect(remove.result!.content[0]!.text).toMatch(/No member of this company/);
      const stillThere = await env.DB.prepare("select 1 as x from member where userId = ? and organizationId = ?").bind(c.users.sharedMember.userId, c.shared.orgId).first();
      expect(stillThere).toBeTruthy();

      // An invitation is for the inviter's company, whatever else is sent.
      const email = `invitee-${c.tag}@tenancy.test`;
      const invite = await callToolAs(c.users.sharedAdmin, "invite_member", { email, orgId: c.enterprise.orgId });
      expect(invite.result?.isError, everything(invite)).toBeUndefined();
      const invitations = await env.DB.prepare("select organizationId from invitation where email = ?").bind(email).all<{ organizationId: string }>();
      expect(invitations.results).toEqual([{ organizationId: c.shared.orgId }]);
    });

    it("ignores a company named in the arguments of any tool", async () => {
      const extras = [{ orgId: c.shared.orgId }, { org_id: c.shared.orgId }, { organizationId: c.shared.orgId }, { tenant: c.shared.orgId }];
      const orders = await limited(extras, (extra) => callToolAs(identityFor(c.enterprise.orgId), "list_orders", { ...extra }));
      const settings = await limited(extras, (extra) => callToolAs({ ...c.users.both, orgId: c.enterprise.orgId }, "get_company_settings", { ...extra }));
      for (const reply of orders) expect(everything(reply)).not.toContain(c.shared.customer);
      for (const reply of settings) if (!reply.result?.isError) expect(reply.result!.structuredContent.currency).toBe("GBP");
    }, SWEEP_TIMEOUT);

    it("resources: a guessed resource URI for another company's order returns nothing", async () => {
      for (const uri of [`sales://orders/${c.enterprise.orderId}`, `sales://companies/${c.enterprise.orgId}`, `sales://schema?org=${c.enterprise.orgId}`]) {
        const reply = await rpc("resources/read", { uri }, uri);
        expect(reply.result, uri).toBeUndefined();
        expect(everything(reply)).not.toContain(c.enterprise.customer);
      }
    });
  });

  // ---------------------------------------------------------------- 7. enterprise routing

  describe("routing", () => {
    const databaseOf = (orgId: string) =>
      forTenant({ orgId }, async (db) => (await db.query<{ d: string }>("SELECT current_database() AS d")).rows[0]!.d, { readOnly: true });
    const sharedName = () => new URL(testDb!.url).pathname.slice(1);
    const enterpriseName = () => new URL(testDb!.enterpriseUrl).pathname.slice(1);

    it("always sends the enterprise company to the enterprise database", async () => {
      const answers = await Promise.all([1, 2, 3].map(() => databaseOf(c.enterprise.orgId)));
      expect(answers).toEqual([enterpriseName(), enterpriseName(), enterpriseName()]);
    });

    it("always sends shared companies to the shared database", async () => {
      const companies = [c.shared.orgId, orgs.alpha, orgs.beta, orgs.empty, "org-tn-never-seen"];
      const answers = await Promise.all(companies.map((orgId) => databaseOf(orgId)));
      expect(answers).toEqual(companies.map(() => sharedName()));
    });

    it("never crosses tenants, even when the calls interleave", async () => {
      const order = [c.shared.orgId, c.enterprise.orgId, orgs.alpha, c.enterprise.orgId, c.shared.orgId, orgs.beta];
      const answers = await Promise.all(order.map((orgId) => databaseOf(orgId)));
      expect(answers).toEqual(order.map((orgId) => (orgId === c.enterprise.orgId ? enterpriseName() : sharedName())));
      // And through the tools: each company's list sees only its own customer, never a decoy.
      const replies = await Promise.all(order.map((orgId) => callToolAs(identityFor(orgId), "list_orders", {})));
      for (const [i, reply] of replies.entries()) {
        const text = everything(reply);
        expect(text).not.toContain(DECOY);
        if (order[i] === c.enterprise.orgId) expect(text).toContain(c.enterprise.customer);
        else expect(text).not.toContain(c.enterprise.customer);
      }
    }, SWEEP_TIMEOUT);

    it("a query with its WHERE clause removed still sees only the company set, on each database", async () => {
      const seen = (orgId: string) =>
        forTenant({ orgId }, async (db) => (await db.query<{ org_id: string }>("SELECT DISTINCT org_id FROM public.customers")).rows.map((r) => r.org_id), {
          readOnly: true,
        });
      // The enterprise database also holds a decoy row of the shared company, and the shared
      // database holds alpha, beta and a decoy row of the enterprise company; RLS hides them.
      const companies = [c.enterprise.orgId, c.shared.orgId, orgs.alpha];
      expect(await Promise.all(companies.map((orgId) => seen(orgId)))).toEqual(companies.map((orgId) => [orgId]));
    });
  });

  // ---------------------------------------------------------------- 8. regression

  describe("regression", () => {
    it("keeps the tools' answers right for each company: one company's totals, not several", async () => {
      for (const company of [c.shared, c.enterprise]) {
        const summary = await callToolAs(identityFor(company.orgId), "get_sales_summary", { groupBy: SUMMARY_GROUP_IDS[0] });
        const content = summary.result!.structuredContent as { totalOrders: number };
        // The seeded order, plus at most the one each create_order test above added.
        expect(content.totalOrders, company.orgId).toBeGreaterThanOrEqual(1);
        expect(content.totalOrders, company.orgId).toBeLessThanOrEqual(2);
      }
    });
  });
});
