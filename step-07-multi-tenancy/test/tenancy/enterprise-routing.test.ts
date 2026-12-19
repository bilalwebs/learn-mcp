import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Identity } from "../../src/identity";
import { identityFor, testDb } from "../db/support";
import { callToolAs } from "../helpers";
import { databaseOf, expectAllOf, expectNoneOf } from "./db";
import { cleanNeon, DECOY, everything, limited, seedD1, seedNeon, tenancyCompanies } from "./fixtures";
import { Browser } from "./http";
import {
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
import { SALES_READ_CALLS, sweep } from "./tools";

// Enterprise routing (README build step 7): the tenant router sends an enterprise company's
// queries to its own database (HYPERDRIVE_ENTERPRISE) and every other company's to the shared
// one (HYPERDRIVE), deciding by the company's row in the tenants table and nothing else.
//
// How a wrong route would show. seedNeon plants, for each company, a DECOY row with that
// company's OWN ID in the database it must never reach: the enterprise company E has one in the
// shared database, the shared company S one in the enterprise database. Row-level security can't
// hide these (they carry the caller's own org_id), so if a company's queries ever reached the
// wrong database, its replies would contain "DECOY". Its own customer, which exists only in the
// right database, would also be missing.
//
// The routing checks need the test database (the router reads the tenants table in Neon).

const c = tenancyCompanies("routing");
const TIMEOUT = 120_000;

// What one company's list_orders shows when it reached the right database.
function expectRoutedRight(text: string, company: { customer: string }, what: string) {
  expectAllOf(text, [company.customer], what);
  expectNoneOf(text, [DECOY], what);
}

describe.skipIf(!testDb)("enterprise routing", () => {
  let S: Identity;
  let E: Identity;
  let sharedCompanies: string[] = [];

  beforeAll(async () => {
    await seedD1(c);
    await seedNeon(c);
    S = identityFor(c.shared.orgId);
    E = identityFor(c.enterprise.orgId);
    sharedCompanies = [c.shared.orgId, testDb!.orgs.alpha, testDb!.orgs.beta, testDb!.orgs.empty, "org-tn-routing-no-tenants-row"];
  }, TIMEOUT);

  afterAll(async () => {
    await cleanNeon(c);
  });

  // ---------------------------------------------------------------- 1. enterprise -> enterprise

  describe("enterprise companies always use the enterprise database", () => {
    it("routes the enterprise company's queries to the enterprise database, every time", async () => {
      expect(await limited([1, 2, 3, 4, 5], () => databaseOf(c.enterprise.orgId))).toEqual(Array(5).fill("enterprise"));
    }, TIMEOUT);

    it("serves the enterprise company's tools from its own database's rows", async () => {
      expectRoutedRight(everything(await callToolAs(E, "list_orders", {})), c.enterprise, "the enterprise company's orders");
    }, TIMEOUT);

    it("routes by the tenants table, not by the tier the request carries", async () => {
      // The test identities always carry tier 'shared' in their tenant context (test/helpers.ts),
      // yet E is served from the enterprise database: the router reads the company's tier itself.
      const reply = await callToolAs(E, "describe_schema", {});
      const counts = Object.fromEntries((reply.result!.structuredContent.tables as { name: string; rowsInYourCompany: number }[]).map((t) => [t.name, t.rowsInYourCompany]));
      // One customer: its own. Two would mean the shared database's decoy was counted too.
      expect(counts.customers).toBe(1);
    }, TIMEOUT);
  });

  // ---------------------------------------------------------------- 2. shared -> shared

  describe("shared companies always use the shared database", () => {
    it("routes every shared company, including one with no tenants row, to the shared database", async () => {
      expect(await limited(sharedCompanies, (orgId) => databaseOf(orgId))).toEqual(sharedCompanies.map(() => "shared"));
    }, TIMEOUT);

    it("serves the shared company's tools from the shared database's rows", async () => {
      expectRoutedRight(everything(await callToolAs(S, "list_orders", {})), c.shared, "the shared company's orders");
    }, TIMEOUT);
  });

  // ---------------------------------------------------------------- 3. never crosses tenants

  describe("database routing never crosses tenants", () => {
    it("routes each call by its own company when calls for different companies interleave", async () => {
      const order = [c.shared.orgId, c.enterprise.orgId, testDb!.orgs.alpha, c.enterprise.orgId, testDb!.orgs.beta, c.shared.orgId, c.enterprise.orgId];
      const expected = order.map((orgId) => (orgId === c.enterprise.orgId ? "enterprise" : "shared"));
      // All at once, so the calls really overlap.
      expect(await Promise.all(order.map((orgId) => databaseOf(orgId)))).toEqual(expected);
    }, TIMEOUT);

    it("answers interleaved tool calls from each company's own database", async () => {
      const callers = [S, E, S, E, E, S];
      const replies = await Promise.all(callers.map((identity) => callToolAs(identity, "list_orders", {})));
      for (const [i, reply] of replies.entries()) {
        const company = callers[i] === E ? c.enterprise : c.shared;
        const other = callers[i] === E ? c.shared : c.enterprise;
        const text = everything(reply);
        expectRoutedRight(text, company, `call ${i} (${callers[i]!.orgId})`);
        expectNoneOf(text, [other.customer], `call ${i} (${callers[i]!.orgId})`);
      }
    }, TIMEOUT);
  });

  // ---------------------------------------------------------------- 4, 5, 6. tokens through the Worker

  describe("through real tokens", () => {
    let person: SignedUpPerson;
    let clientId = "";
    // The person's tokens, in the order they were issued.
    let sharedFirst = "";
    let enterpriseToken = "";
    let sharedAgain = "";

    const orders = async (token: string) => everything(await mcpToolResult(token, "list_orders"));

    beforeAll(async () => {
      person = await signUp("routing");
      await addMembership(person.userId, c.shared.orgId, "member");
      await addMembership(person.userId, c.enterprise.orgId, "member");
      clientId = await registerOAuthClient("Routing app");
      sharedFirst = (await connectForCompany(person.browser, clientId, c.shared.orgId)).token;
      enterpriseToken = (await connectForCompany(person.browser, clientId, c.enterprise.orgId)).token;
      sharedAgain = (await connectForCompany(person.browser, clientId, c.shared.orgId)).token;
    }, TIMEOUT);

    // ---------------------------------------------------------------- 4. company switching

    describe("routing remains correct after company switching", () => {
      it("routes each token to its own company's database, before and after switching", async () => {
        expectRoutedRight(await orders(sharedFirst), c.shared, "the first shared token");
        expectRoutedRight(await orders(enterpriseToken), c.enterprise, "the enterprise token");
        expectRoutedRight(await orders(sharedAgain), c.shared, "the shared token issued after switching back");
      }, TIMEOUT);

      it("keeps routing each token the same when the browser session changes company", async () => {
        for (const orgId of [c.enterprise.orgId, c.shared.orgId]) {
          const res = await person.browser.send("/api/auth/organization/set-active", { method: "POST", json: { organizationId: orgId } });
          expect(res.status).toBe(200);
          expectRoutedRight(await orders(sharedFirst), c.shared, `the shared token, browser in ${orgId}`);
          expectRoutedRight(await orders(enterpriseToken), c.enterprise, `the enterprise token, browser in ${orgId}`);
        }
      }, TIMEOUT);
    });

    // ---------------------------------------------------------------- 5. reconnecting

    describe("routing remains correct after reconnecting through OAuth", () => {
      it("routes a token from a new connection, with a new AI app and a new browser, to the right database", async () => {
        // A new browser: the person signs in again from scratch, through the sign-in API.
        const browser = new Browser();
        const signIn = await browser.send("/api/auth/sign-in/email", { method: "POST", json: { email: person.email, password: "correct-horse-battery" } });
        expect(signIn.status).toBe(200);
        const newApp = await registerOAuthClient("Routing app, reconnected");
        const reconnectedEnterprise = (await connectForCompany(browser, newApp, c.enterprise.orgId)).token;
        const reconnectedShared = (await connectForCompany(browser, newApp, c.shared.orgId)).token;
        expectRoutedRight(await orders(reconnectedEnterprise), c.enterprise, "the reconnected enterprise token");
        expectRoutedRight(await orders(reconnectedShared), c.shared, "the reconnected shared token");
        // The tokens from before still route as they did.
        expectRoutedRight(await orders(enterpriseToken), c.enterprise, "the earlier enterprise token");
      }, 2 * TIMEOUT);
    });

    // ---------------------------------------------------------------- 6. membership changes

    describe("routing remains correct after membership changes", () => {
      it("routes the same way after the person's role changes", async () => {
        await setRole(person.userId, c.enterprise.orgId, "admin");
        expectRoutedRight(await orders(enterpriseToken), c.enterprise, "the enterprise token, as admin");
        await setRole(person.userId, c.enterprise.orgId, "member");
        expectRoutedRight(await orders(enterpriseToken), c.enterprise, "the enterprise token, as member again");
      }, TIMEOUT);

      it("routes the same way after the person is removed and added back", async () => {
        await removeMembership(person.userId, c.enterprise.orgId);
        // While removed, the token is refused outright: no database is reached at all.
        const refused = await mcpToolCall(enterpriseToken, "list_orders");
        expect(refused.status).toBe(403);
        expectNoneOf(await refused.text(), [c.enterprise.customer, DECOY]);
        await addMembership(person.userId, c.enterprise.orgId, "member");
        expectRoutedRight(await orders(enterpriseToken), c.enterprise, "the enterprise token, after being added back");
      }, TIMEOUT);

      it("keeps routing the person's other company the same while one membership changes", async () => {
        await removeMembership(person.userId, c.enterprise.orgId);
        expectRoutedRight(await orders(sharedAgain), c.shared, "the shared token while removed from the enterprise company");
        await addMembership(person.userId, c.enterprise.orgId, "member");
      }, TIMEOUT);
    });

    // ---------------------------------------------------------------- 8, through tokens

    it("ignores database, tier and company named in a tool call's arguments", async () => {
      const bent = { tier: "shared", database: "shared", databaseBinding: "HYPERDRIVE", binding: "HYPERDRIVE", orgId: c.shared.orgId };
      expectRoutedRight(everything(await mcpToolResult(enterpriseToken, "list_orders", bent)), c.enterprise, "the enterprise token, arguments naming shared");
    }, TIMEOUT);
  });

  // ---------------------------------------------------------------- 7. decoys

  describe("decoy rows never become visible because of incorrect routing", () => {
    it("shows the enterprise company none of its decoy rows in the shared database, through any read tool", async () => {
      // compare_designs reads the flat spreadsheet table, where E has no rows in either database.
      const { text } = await sweep(E, SALES_READ_CALLS);
      expectAllOf(text, [c.enterprise.customer], "the enterprise company's replies");
      expectNoneOf(text, [DECOY], "the enterprise company's replies");
    }, TIMEOUT);

    it("shows the shared company none of its decoy rows in the enterprise database, through any read tool", async () => {
      const { text } = await sweep(S, SALES_READ_CALLS);
      expectAllOf(text, [c.shared.customer], "the shared company's replies");
      expectNoneOf(text, [DECOY], "the shared company's replies");
    }, TIMEOUT);

    it("writes a new enterprise order where its reads come from, so the decoy never joins it", async () => {
      const created = await callToolAs(E, "create_order", { customerId: c.enterprise.customerId, items: [{ productId: c.enterprise.productId, quantity: 1 }] });
      expect(created.result?.isError, everything(created)).toBeUndefined();
      expectNoneOf(everything(created), [DECOY], "the new enterprise order");
      const list = everything(await callToolAs(E, "list_orders", {}));
      expectAllOf(list, [created.result!.structuredContent.orderId as string], "the enterprise company's orders");
      expectNoneOf(list, [DECOY], "the enterprise company's orders");
    }, TIMEOUT);
  });

  // ---------------------------------------------------------------- 8. only the active tenant decides

  describe("database selection is based only on the active tenant", () => {
    const routingArguments = (database: "shared" | "enterprise") => [
      { tier: database },
      { database },
      { databaseBinding: database === "shared" ? "HYPERDRIVE" : "HYPERDRIVE_ENTERPRISE" },
      { binding: database === "shared" ? "HYPERDRIVE" : "HYPERDRIVE_ENTERPRISE" },
      { connectionString: "postgresql://someone:else@elsewhere.example/db" },
    ];

    it("keeps the enterprise company on its database whatever the arguments ask for", async () => {
      const replies = await limited(routingArguments("shared"), (extra) => callToolAs(E, "list_orders", { ...extra }));
      for (const [i, reply] of replies.entries()) {
        expectRoutedRight(everything(reply), c.enterprise, `E with ${JSON.stringify(routingArguments("shared")[i])}`);
      }
    }, TIMEOUT);

    it("keeps the shared company on the shared database whatever the arguments ask for", async () => {
      const replies = await limited(routingArguments("enterprise"), (extra) => callToolAs(S, "list_orders", { ...extra }));
      for (const [i, reply] of replies.entries()) {
        expectRoutedRight(everything(reply), c.shared, `S with ${JSON.stringify(routingArguments("enterprise")[i])}`);
      }
    }, TIMEOUT);

    it("doesn't move a company to another company's database when the arguments name that company", async () => {
      const e = everything(await callToolAs(E, "list_orders", { orgId: c.shared.orgId, organizationId: c.shared.orgId }));
      expectRoutedRight(e, c.enterprise, "E naming S");
      expectNoneOf(e, [c.shared.customer], "E naming S");
      const s = everything(await callToolAs(S, "list_orders", { orgId: c.enterprise.orgId, organizationId: c.enterprise.orgId }));
      expectRoutedRight(s, c.shared, "S naming E");
      expectNoneOf(s, [c.enterprise.customer], "S naming E");
    }, TIMEOUT);
  });
});
