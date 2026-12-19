import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ORG_CLAIM } from "../../src/claims";
import { identityFor, testDb } from "../db/support";
import { callToolAs, listTools, rpc } from "../helpers";
import { databaseOf, expectAllOf, expectNoneOf } from "./db";
import { cleanNeon, DECOY, everything, seedD1, seedNeon, tenancyCompanies } from "./fixtures";
import { anonymous, BASE, Browser, claimsOf, forgeClaims, RESOURCE } from "./http";
import {
  connectForCompany,
  addMembership,
  mcpToolCall,
  mcpToolResult,
  registerOAuthClient,
  removeMembership,
  signUp,
  type SignedUpPerson,
} from "./sessions";
import { replyText } from "./tools";

// Regression (README build step 7): one pass over the whole server after every change of steps
// 5 to 7 (company tools, settings, invitations, single sign-on, the tenancy work), to show the
// features that existed before still behave as they did. It checks each area once, end to end;
// the other files in test/tenancy/ check each area in depth.
//
// One person is an ADMIN of this file's shared company S and a MEMBER of its enterprise company
// E, so the same person shows admin and member behaviour, through real tokens.

const c = tenancyCompanies("regress");
const TIMEOUT = 120_000;

// The tools the server offers, unchanged since build step 5.
const EXPECTED_TOOLS = [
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
];

describe("regression", () => {
  let person: SignedUpPerson;
  let clientId = "";
  let sharedToken = ""; // admin of S
  let enterpriseToken = ""; // member of E
  let sharedPages: string[] = [];

  beforeAll(async () => {
    await seedD1(c);
    if (testDb) await seedNeon(c);
    person = await signUp("regress");
    await addMembership(person.userId, c.shared.orgId, "admin");
    await addMembership(person.userId, c.enterprise.orgId, "member");
    clientId = await registerOAuthClient("Regression app");
    const shared = await connectForCompany(person.browser, clientId, c.shared.orgId);
    sharedToken = shared.token;
    sharedPages = shared.pages;
    enterpriseToken = (await connectForCompany(person.browser, clientId, c.enterprise.orgId)).token;
  }, TIMEOUT);

  afterAll(async () => {
    await cleanNeon(c);
  });

  // ---------------------------------------------------------------- 1, 10. existing functionality

  describe("existing functionality", () => {
    it("offers exactly the same tools as before", async () => {
      expect((await listTools()).tools.map((t) => t.name).sort()).toEqual(EXPECTED_TOOLS);
    });

    it("still serves the schema resource and the explore_sales prompt", async () => {
      const resource = await rpc("resources/read", { uri: "sales://schema" }, "sales://schema");
      expect(resource.error, JSON.stringify(resource.error)).toBeUndefined();
      expect(everything(resource.result)).toMatch(/customers/);
      const prompt = await rpc("prompts/get", { name: "explore_sales", arguments: { focus: "revenue" } }, "explore_sales");
      expect(prompt.error, JSON.stringify(prompt.error)).toBeUndefined();
      expect(prompt.result.messages.length).toBeGreaterThan(0);
    });

    it("still serves the sign-in, consent, company, invitation and SSO pages", async () => {
      const signIn = await anonymous("/sign-in", { headers: { accept: "text/html" } });
      expect(signIn.status).toBe(200);
      const html = await signIn.text();
      expect(html).toContain('id="sign-in"');
      expect(html).toContain('id="sign-up"');
      expect(html).toContain('id="sign-in-sso"');
      expect((await anonymous("/consent")).status).toBe(200);
      expect((await anonymous("/select-company")).status).toBe(200);
      // Signed out, the invitation and SSO setup pages ask the person to sign in.
      expect((await anonymous("/accept-invitation?id=inv-regress-missing")).status).toBe(401);
      expect((await anonymous("/sso-setup")).status).toBe(401);
    });

    it("still keeps every auth table, including single sign-on's", async () => {
      const tables = (await env.DB.prepare("select name from sqlite_master where type = 'table'").all<{ name: string }>()).results.map((t) => t.name);
      for (const table of ["user", "session", "account", "member", "organization", "invitation", "jwks", "oauthClient", "ssoProvider"]) expect(tables).toContain(table);
    });
  });

  // ---------------------------------------------------------------- 4. OAuth flow

  describe("the OAuth flow", () => {
    it("still publishes where to sign in, and refuses /mcp without a token", async () => {
      const metadata = await anonymous("/.well-known/oauth-protected-resource/mcp");
      expect(metadata.status).toBe(200);
      expect(((await metadata.json()) as { resource: string }).resource).toBe(RESOURCE);
      const refused = await mcpToolCall(undefined, "list_orders");
      expect(refused.status).toBe(401);
      expect(refused.headers.get("www-authenticate") ?? "").toMatch(/resource_metadata/);
    });

    it("still connects a person with one company straight to consent, for their Personal company", async () => {
      const solo = await signUp("regress-solo");
      const { token, pages } = await connectForCompany(solo.browser, clientId, solo.personalOrgId);
      expect(pages).toEqual(["/consent"]);
      expect(claimsOf(token)[ORG_CLAIM]).toBe(solo.personalOrgId);
    }, TIMEOUT);

    it("still asks a person with several companies to choose", () => {
      expect(sharedPages[0]).toBe("/select-company");
    });

    it("still signs a person in with email and password", async () => {
      const browser = new Browser();
      const res = await browser.send("/api/auth/sign-in/email", { method: "POST", json: { email: person.email, password: "correct-horse-battery" } });
      expect(res.status).toBe(200);
      expect(browser.cookieHeader()).toContain("session_token");
    });
  });

  // ---------------------------------------------------------------- 3. token claims

  describe("token claims", () => {
    it("still name the person, this server and the one company chosen", () => {
      for (const [token, orgId] of [
        [sharedToken, c.shared.orgId],
        [enterpriseToken, c.enterprise.orgId],
      ] as const) {
        const claims = claimsOf(token);
        expect(claims.sub).toBe(person.userId);
        expect([claims.aud].flat()).toContain(RESOURCE);
        expect(claims[ORG_CLAIM]).toBe(orgId);
        expect(String(claims.iss)).toContain(new URL(BASE).host);
        expect(Number(claims.exp) * 1000).toBeGreaterThan(Date.now());
        // No role in the token: the role is read from the database on every call.
        expect(JSON.stringify(claims)).not.toMatch(/"role"/);
      }
    });
  });

  // ---------------------------------------------------------------- 5. MCP tools

  describe.skipIf(!testDb)("the MCP tools", () => {
    it("still answer through /mcp with a token", async () => {
      for (const tool of ["list_orders", "list_my_companies", "get_company_settings", "describe_schema"]) {
        const result = await mcpToolResult(sharedToken, tool);
        expect(result.isError, tool).toBeUndefined();
      }
    }, TIMEOUT);

    it("still answer every read-only sales tool for a seeded company", async () => {
      const calls: [string, Record<string, unknown>][] = [
        ["describe_schema", { table: "orders" }],
        ["answer_business_question", { question: "monthly_revenue" }],
        ["list_orders", { pageSize: 5 }],
        ["get_sales_summary", { groupBy: "customer" }],
        ["compare_designs", { question: "revenue_by_category" }],
      ];
      for (const [tool, args] of calls) {
        const reply = await callToolAs(identityFor(testDb!.orgs.alpha), tool, args);
        expect(reply.result?.isError, `${tool}: ${replyText(reply)}`).toBeUndefined();
      }
    }, TIMEOUT);

    it("still create an order, at the catalog price, in the caller's company", async () => {
      const reply = await callToolAs(identityFor(c.shared.orgId), "create_order", { customerId: c.shared.customerId, items: [{ productId: c.shared.productId, quantity: 2 }] });
      expect(reply.result?.isError, replyText(reply)).toBeUndefined();
      expect(reply.result!.structuredContent).toMatchObject({ customerId: c.shared.customerId, total: 20 });
    }, TIMEOUT);
  });

  // ---------------------------------------------------------------- 2. no leakage

  describe.skipIf(!testDb)("no cross-tenant data leakage", () => {
    it("still keeps the two demo companies apart", async () => {
      // 25 is list_orders' largest page (ORDERS_PAGE_MAX).
      const alpha = everything(await callToolAs(identityFor(testDb!.orgs.alpha), "list_orders", { pageSize: 25 }));
      const beta = everything(await callToolAs(identityFor(testDb!.orgs.beta), "list_orders", { pageSize: 25 }));
      expectAllOf(alpha, ["Amina Khan"], "alpha's orders");
      expectNoneOf(alpha, ["Beta Only Ltd", c.shared.customer, c.enterprise.customer, DECOY], "alpha's orders");
      expectAllOf(beta, ["Beta Only Ltd"], "beta's orders");
      expectNoneOf(beta, ["Amina Khan", c.shared.customer, c.enterprise.customer, DECOY], "beta's orders");
    }, TIMEOUT);

    it("still keeps a person's two companies apart through their tokens", async () => {
      const shared = everything(await mcpToolResult(sharedToken, "list_orders"));
      const enterprise = everything(await mcpToolResult(enterpriseToken, "list_orders"));
      expectAllOf(shared, [c.shared.customer], "the shared token's orders");
      expectNoneOf(shared, [c.enterprise.customer, DECOY], "the shared token's orders");
      expectAllOf(enterprise, [c.enterprise.customer], "the enterprise token's orders");
      expectNoneOf(enterprise, [c.shared.customer, DECOY], "the enterprise token's orders");
    }, TIMEOUT);
  });

  // ---------------------------------------------------------------- 6. company switching

  describe.skipIf(!testDb)("company switching", () => {
    it("still gives a new token for the newly chosen company and leaves the old ones as they were", async () => {
      const again = (await connectForCompany(person.browser, clientId, c.shared.orgId)).token;
      expect(claimsOf(again)[ORG_CLAIM]).toBe(c.shared.orgId);
      const current = async (token: string) =>
        ((await mcpToolResult(token, "list_my_companies")).structuredContent.companies as { name: string; current: boolean }[]).filter((x) => x.current).map((x) => x.name);
      expect(await current(again)).toEqual([`Shared Co ${c.tag}`]);
      expect(await current(enterpriseToken)).toEqual([`Enterprise Co ${c.tag}`]);
      expect(await current(sharedToken)).toEqual([`Shared Co ${c.tag}`]);
    }, TIMEOUT);
  });

  // ---------------------------------------------------------------- 7. enterprise routing

  describe.skipIf(!testDb)("enterprise routing", () => {
    it("still routes the enterprise company to its own database, and the others to the shared one", async () => {
      expect(await databaseOf(c.enterprise.orgId)).toBe("enterprise");
      expect(await databaseOf(c.shared.orgId)).toBe("shared");
      expect(await databaseOf(testDb!.orgs.alpha)).toBe("shared");
    }, TIMEOUT);
  });

  // ---------------------------------------------------------------- 9. settings

  describe.skipIf(!testDb)("company settings", () => {
    it("still lets an admin change them, and shows the change", async () => {
      const saved = await mcpToolResult(sharedToken, "update_company_settings", { currency: "PKR", fiscalYearStart: 7, salesThreshold: 1500 });
      expect(saved.isError, replyText({ id: 1, result: saved })).toBeUndefined();
      expect((await mcpToolResult(sharedToken, "get_company_settings")).structuredContent).toEqual({ currency: "PKR", fiscalYearStart: 7, salesThreshold: 1500 });
    }, TIMEOUT);

    it("still keeps them per company, cached under the company's own key", async () => {
      // The enterprise company was never changed: it has the defaults.
      expect((await mcpToolResult(enterpriseToken, "get_company_settings")).structuredContent).toEqual({ currency: "USD", fiscalYearStart: 1, salesThreshold: 0 });
      expect(JSON.parse((await env.SETTINGS.get(`org:${c.shared.orgId}:settings`))!).currency).toBe("PKR");
    }, TIMEOUT);

    it("still refuses a change from a member, and rejects invalid values", async () => {
      const byMember = await mcpToolResult(enterpriseToken, "update_company_settings", { currency: "EUR" });
      expect(byMember.isError).toBe(true);
      expect(replyText({ id: 1, result: byMember })).toMatch(/403/);
      const invalid = await callToolAs({ ...identityFor(c.shared.orgId), role: "admin", userId: person.userId }, "update_company_settings", { currency: "euro", fiscalYearStart: 13 });
      expect(invalid.result?.isError ?? Boolean(invalid.error)).toBe(true);
      expect((await mcpToolResult(sharedToken, "get_company_settings")).structuredContent.currency).toBe("PKR");
    }, TIMEOUT);
  });

  // ---------------------------------------------------------------- 8. authorization (last: it removes access)

  describe("authorization", () => {
    it.skipIf(!testDb)("still refuses an admin-only tool to a member", async () => {
      const result = await mcpToolResult(enterpriseToken, "list_company_members");
      expect(result.isError).toBe(true);
      expect(replyText({ id: 1, result })).toMatch(/403/);
    }, TIMEOUT);

    it("still refuses an edited token", async () => {
      expect((await mcpToolCall(forgeClaims(enterpriseToken, { [ORG_CLAIM]: c.shared.orgId }), "list_orders")).status).toBe(401);
    });

    it("still refuses a removed member on their next call, and only for that company", async () => {
      await removeMembership(person.userId, c.enterprise.orgId);
      expect((await mcpToolCall(enterpriseToken, "list_orders")).status).toBe(403);
      if (testDb) expect((await mcpToolCall(sharedToken, "list_orders")).status).toBe(200);
    }, TIMEOUT);
  });
});
