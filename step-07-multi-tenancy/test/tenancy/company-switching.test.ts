import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ORG_CLAIM } from "../../src/claims";
import { testDb } from "../db/support";
import { expectAllOf, expectNoneOf } from "./db";
import { cleanNeon, DECOY, everything, seedD1, seedNeon, tenancyCompanies } from "./fixtures";
import { claimsOf, RESOURCE } from "./http";
import { activeCompanies, addMembership, connectForCompany, mcpToolResult, registerOAuthClient, signUp, type SignedUpPerson } from "./sessions";

// Company switching (README build step 7), through the real Worker. A person who belongs to
// several companies connects an AI app once per company. Each connection's token speaks for the
// one company chosen when it was made, for its whole life: switching means connecting again,
// which gives a NEW token for the new company and leaves the old one as it was.
//
// The person signs up (and gets a Personal company), and is also a member of this file's
// shared-tier and enterprise companies. They connect the same AI app three times: for the shared
// company, then the enterprise company, then the shared company again.
//
// Served /mcp requests read the company's tier from Neon, so the checks of what a token can see
// need the test database. The checks of the tokens themselves don't.

const c = tenancyCompanies("switching");
const TIMEOUT = 120_000;

interface Issued {
  token: string;
  pages: string[];
  // The session's active company right after the token was issued.
  activeAfter: (string | null)[];
}

describe("company switching", () => {
  let person: SignedUpPerson;
  let others: string[] = [];
  let first: Issued; // the shared company
  let second: Issued; // the enterprise company
  let third: Issued; // the shared company again

  beforeAll(async () => {
    await seedD1(c);
    if (testDb) await seedNeon(c);
    person = await signUp("switching");
    await addMembership(person.userId, c.shared.orgId, "member");
    await addMembership(person.userId, c.enterprise.orgId, "member");
    // Every company ID a token must NOT name, depending on which one it is for.
    others = [person.personalOrgId, c.shared.orgId, c.enterprise.orgId];

    const clientId = await registerOAuthClient("Switching app");
    const connect = async (orgId: string): Promise<Issued> => {
      const { token, pages } = await connectForCompany(person.browser, clientId, orgId);
      return { token, pages, activeAfter: await activeCompanies(person.userId) };
    };
    first = await connect(c.shared.orgId);
    second = await connect(c.enterprise.orgId);
    third = await connect(c.shared.orgId);
  }, TIMEOUT);

  afterAll(async () => {
    await cleanNeon(c);
  });

  const issued = () =>
    [
      ["first (shared)", first, c.shared.orgId],
      ["second (enterprise)", second, c.enterprise.orgId],
      ["third (shared again)", third, c.shared.orgId],
    ] as const;

  // ---------------------------------------------------------------- 1. one company per token

  describe("a token represents exactly one company", () => {
    it("asks a person in several companies which one each connection is for", () => {
      for (const [name, connection] of issued()) expect(connection.pages[0], name).toBe("/select-company");
    });

    it("names exactly one company, as a single string, in its company claim", () => {
      for (const [name, { token }, orgId] of issued()) {
        const claim = claimsOf(token)[ORG_CLAIM];
        expect(typeof claim, name).toBe("string");
        expect(claim, name).toBe(orgId);
      }
    });

    it("names no other company of the person anywhere in its claims", () => {
      for (const [name, { token }, orgId] of issued()) {
        const otherCompanies = others.filter((id) => id !== orgId);
        expectNoneOf(everything(claimsOf(token)), otherCompanies, `the ${name} token's claims`);
      }
    });
  });

  // ---------------------------------------------------------------- 5. claims match the active company

  describe("token claims match the active company", () => {
    it("names the company the session was in when the token was issued", () => {
      for (const [name, connection, orgId] of issued()) {
        expect(connection.activeAfter, name).toContain(orgId);
        expect(claimsOf(connection.token)[ORG_CLAIM], name).toBe(orgId);
      }
    });

    it("is for this person and for this server, whichever company it names", () => {
      for (const [name, { token }] of issued()) {
        const claims = claimsOf(token);
        expect(claims.sub, name).toBe(person.userId);
        expect([claims.aud].flat(), name).toContain(RESOURCE);
      }
    });

    it("never names the person's Personal company, which was not chosen", () => {
      for (const [name, { token }] of issued()) expect(claimsOf(token)[ORG_CLAIM], name).not.toBe(person.personalOrgId);
    });

    it("issues a different token for each connection", () => {
      expect(new Set([first.token, second.token, third.token]).size).toBe(3);
    });
  });

  // ---------------------------------------------------------------- 2, 3, 4. tenant context

  describe.skipIf(!testDb)("the tenant context follows the token", () => {
    // What a token sees: its company's orders, and which company list_my_companies marks current.
    async function seenBy(token: string) {
      const orders = await mcpToolResult(token, "list_orders");
      const companies = (await mcpToolResult(token, "list_my_companies")).structuredContent.companies as { name: string; current: boolean }[];
      return { orders: everything(orders), current: companies.filter((x) => x.current).map((x) => x.name) };
    }

    it("switching companies changes the tenant context: each token sees its own company", async () => {
      const shared = await seenBy(first.token);
      const enterprise = await seenBy(second.token);

      expectAllOf(shared.orders, [c.shared.customer], "the shared token's orders");
      expectNoneOf(shared.orders, [c.enterprise.customer, DECOY], "the shared token's orders");
      expect(shared.current).toEqual([`Shared Co ${c.tag}`]);

      expectAllOf(enterprise.orders, [c.enterprise.customer], "the enterprise token's orders");
      expectNoneOf(enterprise.orders, [c.shared.customer, DECOY], "the enterprise token's orders");
      expect(enterprise.current).toEqual([`Enterprise Co ${c.tag}`]);
    }, TIMEOUT);

    it("old tokens keep their original company after the person switched", async () => {
      // The first token was issued for the shared company; two connections later, after the
      // person switched to the enterprise company and back, it still speaks for the shared one.
      const firstNow = await seenBy(first.token);
      expectAllOf(firstNow.orders, [c.shared.customer], "the first token's orders");
      expectNoneOf(firstNow.orders, [c.enterprise.customer], "the first token's orders");
      expect(firstNow.current).toEqual([`Shared Co ${c.tag}`]);

      // The enterprise token was followed by a new shared connection, and still speaks for the
      // enterprise company.
      const secondNow = await seenBy(second.token);
      expectAllOf(secondNow.orders, [c.enterprise.customer], "the second token's orders");
      expectNoneOf(secondNow.orders, [c.shared.customer], "the second token's orders");
      expect(secondNow.current).toEqual([`Enterprise Co ${c.tag}`]);
    }, TIMEOUT);

    it("new tokens use the newly selected company", async () => {
      // The third token was issued after switching back to the shared company.
      const thirdNow = await seenBy(third.token);
      expectAllOf(thirdNow.orders, [c.shared.customer], "the third token's orders");
      expectNoneOf(thirdNow.orders, [c.enterprise.customer], "the third token's orders");
      expect(thirdNow.current).toEqual([`Shared Co ${c.tag}`]);
    }, TIMEOUT);

    it("a token's company doesn't move when the person changes company in the browser", async () => {
      // Switching the browser session's active company is not a connection: no token changes.
      const res = await person.browser.send("/api/auth/organization/set-active", { method: "POST", json: { organizationId: c.enterprise.orgId } });
      expect(res.status).toBe(200);
      expect(await activeCompanies(person.userId)).toContain(c.enterprise.orgId);
      const thirdNow = await seenBy(third.token);
      expectAllOf(thirdNow.orders, [c.shared.customer], "the third token's orders");
      expectNoneOf(thirdNow.orders, [c.enterprise.customer], "the third token's orders");
      expect(claimsOf(third.token)[ORG_CLAIM]).toBe(c.shared.orgId);
    }, TIMEOUT);
  });
});
