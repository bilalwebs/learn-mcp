import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { identityFor, testDb } from "../db/support";
import { BUSINESS_TABLES, databaseOf, expectAllOf, expectNoneOf, rowsInEachDatabase, visibleOrgIds } from "./db";
import { cleanNeon, DECOY, limited, seedNeon, tenancyCompanies } from "./fixtures";
import { failedCalls, SALES_READ_CALLS, sweep } from "./tools";

// Enterprise database isolation (README build step 7): an enterprise company's data lives in its
// own database, reached through its own Hyperdrive binding, and must never meet a shared-tier
// company's data, in either direction.
//
// seedNeon gives this file a shared-tier company (rows in the shared database) and an
// enterprise company (a tenants row saying so, and rows in the enterprise database). It also
// plants decoys: the shared company's ID with a row INSIDE the enterprise database, and the
// enterprise company's ID with a row INSIDE the shared database. A decoy can only appear if a
// company's queries reached the wrong database, or row-level security let another company's
// rows through there.

const c = tenancyCompanies("entiso");
const SWEEP_TIMEOUT = 120_000;
// The demo data of the seeded shared-tier companies alpha and beta.
const SHARED_DEMO = ["Amina Khan", "Beta Only Ltd"];
// The tables every seeded company has rows in.
const SEEDED_TABLES = ["categories", "products", "customers", "orders", "order_items"] as const;
// compare_designs reads the flat spreadsheet table, which the enterprise company has no rows in.
const ENTERPRISE_CALLS = SALES_READ_CALLS.filter(([tool]) => tool !== "compare_designs");

describe.skipIf(!testDb)("enterprise database isolation", () => {
  let sharedCompanies: string[] = [];

  beforeAll(async () => {
    sharedCompanies = [c.shared.orgId, testDb!.orgs.alpha, testDb!.orgs.beta];
    await seedNeon(c);
  }, 120_000);

  afterAll(async () => {
    await cleanNeon(c);
  });

  it("keeps each company's real rows in its own database, with only the decoys elsewhere", async () => {
    // As the owner (BYPASSRLS), so this is where the rows really are.
    expect(await rowsInEachDatabase("SELECT 1 FROM public.orders WHERE order_id = $1", [c.enterprise.orderId])).toEqual({ shared: 0, enterprise: 1 });
    expect(await rowsInEachDatabase("SELECT 1 FROM public.orders WHERE order_id = $1", [c.shared.orderId])).toEqual({ shared: 1, enterprise: 0 });
    expect(await rowsInEachDatabase("SELECT 1 FROM public.customers WHERE org_id = $1 AND customer_name LIKE 'DECOY%'", [c.enterprise.orgId])).toEqual({ shared: 1, enterprise: 0 });
    expect(await rowsInEachDatabase("SELECT 1 FROM public.customers WHERE org_id = $1 AND customer_name LIKE 'DECOY%'", [c.shared.orgId])).toEqual({ shared: 0, enterprise: 1 });
  });

  // ---------------------------------------------------------------- 1. enterprise data, shared tenants

  describe("enterprise data is inaccessible to shared tenants", () => {
    it("never shows this file's shared company the enterprise company's data", async () => {
      const { replies, text } = await sweep(identityFor(c.shared.orgId));
      expect(failedCalls(SALES_READ_CALLS, replies).filter((call) => !call.startsWith("compare_designs"))).toEqual([]);
      expectAllOf(text, [c.shared.customer], "the shared company's replies");
      expectNoneOf(text, [c.enterprise.customer, c.enterprise.orderId, DECOY], "the shared company's replies");
    }, SWEEP_TIMEOUT);

    it("never shows the demo shared companies the enterprise company's data", async () => {
      for (const orgId of [testDb!.orgs.alpha, testDb!.orgs.beta]) {
        const { text } = await sweep(identityFor(orgId));
        expectNoneOf(text, [c.enterprise.customer, c.enterprise.orderId, DECOY], `${orgId}'s replies`);
      }
    }, 2 * SWEEP_TIMEOUT);

    it("never lets a shared company's queries see the enterprise company's org_id, in any table", async () => {
      const cases = sharedCompanies.flatMap((orgId) => BUSINESS_TABLES.map((table) => [orgId, table] as const));
      const seen = await limited(cases, ([orgId, table]) => visibleOrgIds(orgId, table));
      for (const [i, [orgId, table]] of cases.entries()) expect(seen[i], `${table} seen by ${orgId}`).not.toContain(c.enterprise.orgId);
    }, SWEEP_TIMEOUT);
  });

  // ---------------------------------------------------------------- 2. shared data, enterprise tenant

  describe("shared data is inaccessible to the enterprise tenant", () => {
    it("never shows the enterprise company any shared company's data", async () => {
      const { replies, text } = await sweep(identityFor(c.enterprise.orgId), ENTERPRISE_CALLS);
      expect(failedCalls(ENTERPRISE_CALLS, replies)).toEqual([]);
      expectAllOf(text, [c.enterprise.customer], "the enterprise company's replies");
      expectNoneOf(text, [c.shared.customer, c.shared.orderId, ...SHARED_DEMO, DECOY], "the enterprise company's replies");
    }, SWEEP_TIMEOUT);

    it("gives the enterprise company's compare_designs no shared company's spreadsheet rows", async () => {
      const { text } = await sweep(
        identityFor(c.enterprise.orgId),
        SALES_READ_CALLS.filter(([tool]) => tool === "compare_designs"),
      );
      expectNoneOf(text, [c.shared.customer, ...SHARED_DEMO, DECOY], "the enterprise company's compare_designs replies");
    }, SWEEP_TIMEOUT);

    it("never lets the enterprise company's queries see a shared company's org_id, in any table", async () => {
      const seen = await limited(BUSINESS_TABLES, (table) => visibleOrgIds(c.enterprise.orgId, table));
      for (const [i, table] of BUSINESS_TABLES.entries()) {
        for (const orgId of sharedCompanies) expect(seen[i], `${table} seen by the enterprise company`).not.toContain(orgId);
      }
    }, SWEEP_TIMEOUT);
  });

  // ---------------------------------------------------------------- 3. enterprise routing

  describe("enterprise routing never exposes shared data", () => {
    it("sends the enterprise company's queries to the enterprise database", async () => {
      expect(await limited([1, 2, 3], () => databaseOf(c.enterprise.orgId))).toEqual(["enterprise", "enterprise", "enterprise"]);
    }, SWEEP_TIMEOUT);

    it("shows the enterprise company exactly its own org_id there, not the shared company's decoy beside it", async () => {
      // The enterprise database holds a decoy row with the shared company's ID in every table.
      const seen = await limited(SEEDED_TABLES, (table) => visibleOrgIds(c.enterprise.orgId, table));
      for (const [i, table] of SEEDED_TABLES.entries()) expect(seen[i], table).toEqual([c.enterprise.orgId]);
    }, SWEEP_TIMEOUT);
  });

  // ---------------------------------------------------------------- 4. shared routing

  describe("shared routing never exposes enterprise data", () => {
    it("sends every shared company's queries to the shared database", async () => {
      // Including a company with no tenants row at all, which is on the shared tier.
      const companies = [...sharedCompanies, testDb!.orgs.empty, "org-tn-entiso-unknown"];
      expect(await limited(companies, (orgId) => databaseOf(orgId))).toEqual(companies.map(() => "shared"));
    }, SWEEP_TIMEOUT);

    it("shows a shared company exactly its own org_id there, not the enterprise company's decoy beside it", async () => {
      // The shared database holds a decoy row with the enterprise company's ID in every table.
      const seen = await limited(SEEDED_TABLES, (table) => visibleOrgIds(c.shared.orgId, table));
      for (const [i, table] of SEEDED_TABLES.entries()) expect(seen[i], table).toEqual([c.shared.orgId]);
    }, SWEEP_TIMEOUT);
  });
});
