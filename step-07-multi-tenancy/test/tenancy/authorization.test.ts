import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ORG_CLAIM } from "../../src/claims";
import { testDb } from "../db/support";
import { listTools } from "../helpers";
import { expectNoneOf } from "./db";
import { cleanNeon, everything, seedD1, seedNeon, tenancyCompanies } from "./fixtures";
import { claimsOf, forgeClaims } from "./http";
import {
  activeCompanies,
  addMembership,
  connectForCompany,
  mcpToolCall,
  mcpToolResult,
  registerOAuthClient,
  removeMembership,
  setRole,
  signUp,
  type SignedUpPerson,
} from "./sessions";
import { replyText } from "./tools";

// Authorization (README build step 7), through the real Worker with real access tokens.
//
// A token says who the person is and which company the connection is for. It does NOT say they
// may still act there: /mcp re-reads the person's membership and role in D1 on every request.
// So removing someone, or changing their role, takes effect on their very next call, with the
// same token, and no token, however valid its signature, gets past a missing membership.
//
// Refusals (401 for a bad token, 403 for no membership) happen before the request's tier is read
// from Neon, so they need no test database. Checks that a call IS served need it.

const c = tenancyCompanies("authz");
const TIMEOUT = 120_000;

// A person, signed up, made a member of the given companies, with one token per company.
async function personWithTokens(label: string, clientId: string, memberships: [orgId: string, role: "admin" | "member"][]) {
  const person = await signUp(label);
  for (const [orgId, role] of memberships) await addMembership(person.userId, orgId, role);
  const tokens: Record<string, string> = {};
  for (const [orgId] of memberships) tokens[orgId] = (await connectForCompany(person.browser, clientId, orgId)).token;
  return { person, tokens };
}

const status = async (token: string | undefined, tool = "list_orders") => (await mcpToolCall(token, tool)).status;

describe("authorization", () => {
  let clientId = "";
  let toolNames: string[] = [];

  beforeAll(async () => {
    await seedD1(c);
    if (testDb) await seedNeon(c);
    clientId = await registerOAuthClient("Authorization app");
    toolNames = (await listTools()).tools.map((t) => t.name);
  }, TIMEOUT);

  afterAll(async () => {
    await cleanNeon(c);
  });

  // ---------------------------------------------------------------- 1. removed members

  describe("removed members lose access immediately", () => {
    let person: SignedUpPerson;
    let tokens: Record<string, string> = {};

    beforeAll(async () => {
      ({ person, tokens } = await personWithTokens("removed", clientId, [
        [c.shared.orgId, "member"],
        [c.enterprise.orgId, "member"],
      ]));
    }, TIMEOUT);

    it.skipIf(!testDb)("serves the token while the person is a member", async () => {
      expect(await status(tokens[c.shared.orgId])).toBe(200);
    }, TIMEOUT);

    it("refuses the very next call once the person is removed, with the same token", async () => {
      await removeMembership(person.userId, c.shared.orgId);
      expect(await status(tokens[c.shared.orgId])).toBe(403);
      expect(await status(tokens[c.shared.orgId], "list_my_companies")).toBe(403);
    }, TIMEOUT);

    it.skipIf(!testDb)("leaves the person's token for their other company working", async () => {
      expect(await status(tokens[c.enterprise.orgId])).toBe(200);
    }, TIMEOUT);

    it("refuses that one too once that membership is removed", async () => {
      await removeMembership(person.userId, c.enterprise.orgId);
      expect(await status(tokens[c.enterprise.orgId])).toBe(403);
    });
  });

  // ---------------------------------------------------------------- 2. non-members

  describe("non-members receive 403", () => {
    it("refuses a valid token on its very first call if the person is no longer a member", async () => {
      const { person, tokens } = await personWithTokens("never-used", clientId, [[c.shared.orgId, "member"]]);
      await removeMembership(person.userId, c.shared.orgId);
      const res = await mcpToolCall(tokens[c.shared.orgId], "list_orders");
      expect(res.status).toBe(403);
      // The refusal reveals nothing of the company's data.
      expectNoneOf(await res.text(), [c.shared.customer, c.shared.orderId]);
    }, TIMEOUT);

    it("refuses every tool, not only some, to a non-member", async () => {
      const { person, tokens } = await personWithTokens("every-tool", clientId, [[c.enterprise.orgId, "member"]]);
      await removeMembership(person.userId, c.enterprise.orgId);
      for (const tool of toolNames) expect(await status(tokens[c.enterprise.orgId], tool), tool).toBe(403);
    }, TIMEOUT);

    it("refuses a removed admin too, even on an admin-only tool", async () => {
      // Having been an admin gives nothing once the membership is gone.
      const { person, tokens } = await personWithTokens("removed-admin", clientId, [[c.shared.orgId, "admin"]]);
      await removeMembership(person.userId, c.shared.orgId);
      expect(await status(tokens[c.shared.orgId], "list_company_members")).toBe(403);
    }, TIMEOUT);
  });

  // ---------------------------------------------------------------- 3. wrong-company tokens

  describe("wrong-company tokens fail", () => {
    let person: SignedUpPerson;
    let sharedToken = "";

    beforeAll(async () => {
      const made = await personWithTokens("wrong-company", clientId, [[c.shared.orgId, "member"]]);
      person = made.person;
      sharedToken = made.tokens[c.shared.orgId]!;
    }, TIMEOUT);

    it("refuses a token whose company claim was changed to another company", async () => {
      expect(await status(forgeClaims(sharedToken, { [ORG_CLAIM]: c.enterprise.orgId }))).toBe(401);
    });

    it("refuses a token whose company claim was changed to the person's own other company", async () => {
      // Even a company the person really belongs to: the signature no longer matches.
      expect(await status(forgeClaims(sharedToken, { [ORG_CLAIM]: person.personalOrgId }))).toBe(401);
    });

    it("refuses a token whose person was changed to someone who is a member", async () => {
      expect(await status(forgeClaims(sharedToken, { sub: c.users.sharedAdmin.userId }))).toBe(401);
    });

    it("refuses a token whose company claim was removed, or turned into a list", async () => {
      expect(await status(forgeClaims(sharedToken, { [ORG_CLAIM]: undefined }))).toBe(401);
      expect(await status(forgeClaims(sharedToken, { [ORG_CLAIM]: [c.shared.orgId, c.enterprise.orgId] }))).toBe(401);
    });

    it("refuses a token issued for another server", async () => {
      expect(await status(forgeClaims(sharedToken, { aud: "https://another-server.example/mcp" }))).toBe(401);
    });

    it("refuses no token, and a token that is not a token", async () => {
      expect(await status(undefined)).toBe(401);
      expect(await status("not-a-token")).toBe(401);
    });
  });

  // ---------------------------------------------------------------- 4. companies the person isn't in

  describe("users cannot access companies they are not members of", () => {
    let person: SignedUpPerson;
    let sharedToken = "";

    beforeAll(async () => {
      const made = await personWithTokens("outsider", clientId, [[c.shared.orgId, "member"]]);
      person = made.person;
      sharedToken = made.tokens[c.shared.orgId]!;
    }, TIMEOUT);

    it("refuses choosing a company the person doesn't belong to, so no token can be issued for it", async () => {
      const res = await person.browser.send("/api/auth/organization/set-active", { method: "POST", json: { organizationId: c.enterprise.orgId } });
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(await activeCompanies(person.userId)).not.toContain(c.enterprise.orgId);
    });

    it("never issues a token whose company the person doesn't belong to", async () => {
      // The person's only tokens are for companies they chose and belong to.
      expect(claimsOf(sharedToken)[ORG_CLAIM]).toBe(c.shared.orgId);
    });

    it.skipIf(!testDb)("lists only the person's own companies, never the one they are not in", async () => {
      const text = everything(await mcpToolResult(sharedToken, "list_my_companies"));
      expectNoneOf(text, [c.enterprise.orgId, `Enterprise Co ${c.tag}`]);
    }, TIMEOUT);

    it.skipIf(!testDb)("reaches only their own company's data, whatever company the arguments name", async () => {
      const text = everything(await mcpToolResult(sharedToken, "list_orders", { orgId: c.enterprise.orgId, organizationId: c.enterprise.orgId }));
      expectNoneOf(text, [c.enterprise.customer, c.enterprise.orderId]);
    }, TIMEOUT);
  });

  // ---------------------------------------------------------------- 5. membership changes

  describe("membership changes take effect immediately", () => {
    let person: SignedUpPerson;
    let token = "";

    beforeAll(async () => {
      const made = await personWithTokens("role-change", clientId, [[c.shared.orgId, "admin"]]);
      person = made.person;
      token = made.tokens[c.shared.orgId]!;
    }, TIMEOUT);

    it.skipIf(!testDb)("lets an admin use an admin-only tool", async () => {
      const result = await mcpToolResult(token, "list_company_members");
      expect(result.isError).toBeUndefined();
    }, TIMEOUT);

    it.skipIf(!testDb)("refuses the same token's admin-only call once the admin is demoted", async () => {
      await setRole(person.userId, c.shared.orgId, "member");
      for (const tool of ["list_company_members", "update_company_settings"]) {
        const result = await mcpToolResult(token, tool, tool === "update_company_settings" ? { currency: "EUR" } : {});
        expect(result.isError, tool).toBe(true);
        expect(replyText({ id: 1, result }), tool).toMatch(/403/);
      }
    }, TIMEOUT);

    it.skipIf(!testDb)("allows it again, with the same token, once they are made admin again", async () => {
      await setRole(person.userId, c.shared.orgId, "admin");
      expect((await mcpToolResult(token, "list_company_members")).isError).toBeUndefined();
    }, TIMEOUT);

    it("refuses the token once removed, and serves it again once re-added", async () => {
      await removeMembership(person.userId, c.shared.orgId);
      expect(await status(token)).toBe(403);
      await addMembership(person.userId, c.shared.orgId, "member");
      if (testDb) expect(await status(token)).toBe(200);
      else expect(await status(token)).not.toBe(403);
    }, TIMEOUT);
  });

  // ---------------------------------------------------------------- 6. tokens never bypass membership

  describe("tokens never bypass membership checks", () => {
    it("refuses a freshly issued, correctly signed token once the membership is gone", async () => {
      const { person, tokens } = await personWithTokens("fresh", clientId, [[c.enterprise.orgId, "admin"]]);
      const token = tokens[c.enterprise.orgId]!;
      // The token is genuine: issued just now, for this server, this person and this company.
      const claims = claimsOf(token);
      expect([claims.sub, claims[ORG_CLAIM]]).toEqual([person.userId, c.enterprise.orgId]);
      expect(Number(claims.exp) * 1000).toBeGreaterThan(Date.now());
      await removeMembership(person.userId, c.enterprise.orgId);
      expect(await status(token)).toBe(403);
    }, TIMEOUT);

    it("refuses a token for a company the person is still in, if that one membership is removed", async () => {
      // Belonging to another company doesn't help: the check is for the token's company.
      const { person, tokens } = await personWithTokens("one-of-two", clientId, [
        [c.shared.orgId, "member"],
        [c.enterprise.orgId, "member"],
      ]);
      await removeMembership(person.userId, c.shared.orgId);
      expect(await status(tokens[c.shared.orgId])).toBe(403);
      expect(await status(tokens[c.shared.orgId], "list_my_companies")).toBe(403);
    }, TIMEOUT);

    it("takes the role from the database, not from the token, on every call", async () => {
      // A member's token, used after promotion, acts as an admin without being reissued; after
      // demotion, as a member again. The role is never carried by the token.
      const { person, tokens } = await personWithTokens("role-source", clientId, [[c.shared.orgId, "member"]]);
      const token = tokens[c.shared.orgId]!;
      expect(JSON.stringify(claimsOf(token))).not.toMatch(/"role"|admin/);
      if (!testDb) return;
      expect((await mcpToolResult(token, "list_company_members")).isError).toBe(true);
      await setRole(person.userId, c.shared.orgId, "admin");
      expect((await mcpToolResult(token, "list_company_members")).isError).toBeUndefined();
      await setRole(person.userId, c.shared.orgId, "member");
      expect((await mcpToolResult(token, "list_company_members")).isError).toBe(true);
    }, TIMEOUT);
  });
});
