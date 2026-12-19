import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { adminSql, identityFor, testDb } from "../db/support";
import { BUSINESS_TABLES, expectAllOf, expectNoneOf, expectOnlyCompany, visibleOrgIds } from "./db";
import { cleanNeon, DECOY, limited, seedNeon, tenancyCompanies } from "./fixtures";
import { failedCalls, SALES_READ_CALLS, sweep } from "./tools";

// Shared database isolation (README build step 7): companies on the shared tier share the same
// tables, and must still never see each other's rows.
//
// Company A is alpha and company B is beta, both seeded with the demo data by global setup;
// beta's first customer is renamed 'Beta Only Ltd' so a leak is visible. seedNeon adds this
// file's own shared-tier company, and a decoy row with the enterprise company's ID, to the same
// shared tables, so they hold several companies' rows at once.

const c = tenancyCompanies("sharediso");
const SWEEP_TIMEOUT = 120_000;
const A_MARKER = "Amina Khan";
const B_MARKER = "Beta Only Ltd";

describe.skipIf(!testDb)("shared database isolation", () => {
  let A = "";
  let B = "";

  beforeAll(async () => {
    A = testDb!.orgs.alpha;
    B = testDb!.orgs.beta;
    await seedNeon(c);
  }, 120_000);

  afterAll(async () => {
    await cleanNeon(c);
  });

  it("really is one set of shared tables holding several companies", async () => {
    // As the owner (BYPASSRLS): the shared customers table holds A, B, this file's company and the decoy.
    const companies = (await adminSql<{ org_id: string }>("SELECT DISTINCT org_id FROM public.customers")).map((r) => r.org_id);
    expect(companies).toEqual(expect.arrayContaining([A, B, c.shared.orgId, c.enterprise.orgId]));
  });

  it("never shows company A anything of company B", async () => {
    const { replies, text } = await sweep(identityFor(A));
    expect(failedCalls(SALES_READ_CALLS, replies)).toEqual([]);
    expectAllOf(text, [A_MARKER], "company A's replies");
    expectNoneOf(text, [B_MARKER, c.shared.customer, DECOY], "company A's replies");
  }, SWEEP_TIMEOUT);

  it("never shows company B anything of company A", async () => {
    const { replies, text } = await sweep(identityFor(B));
    expect(failedCalls(SALES_READ_CALLS, replies)).toEqual([]);
    expectAllOf(text, [B_MARKER], "company B's replies");
    expectNoneOf(text, [A_MARKER, c.shared.customer, DECOY], "company B's replies");
  }, SWEEP_TIMEOUT);

  it("never shows a third shared company anything of A or B", async () => {
    const { text } = await sweep(identityFor(c.shared.orgId));
    expectAllOf(text, [c.shared.customer], "the third company's replies");
    expectNoneOf(text, [A_MARKER, B_MARKER, DECOY], "the third company's replies");
  }, SWEEP_TIMEOUT);

  it("leaks no shared table: with no WHERE clause, each company sees only its own org_id", async () => {
    const companies = [A, B, c.shared.orgId];
    const cases = companies.flatMap((orgId) => BUSINESS_TABLES.map((table) => [orgId, table] as const));
    const seen = await limited(cases, ([orgId, table]) => visibleOrgIds(orgId, table));
    for (const [i, [orgId, table]] of cases.entries()) expectOnlyCompany(seen[i]!, orgId, `${table} seen by ${orgId}`);
  }, SWEEP_TIMEOUT);

  it("shows each company exactly its own org_id in every table it has rows in", async () => {
    // The tables every seeded company has rows in, so an empty answer would be a failure too.
    const tables = ["categories", "products", "customers", "orders", "order_items"] as const;
    const cases = [A, B, c.shared.orgId].flatMap((orgId) => tables.map((table) => [orgId, table] as const));
    const seen = await limited(cases, ([orgId, table]) => visibleOrgIds(orgId, table));
    for (const [i, [orgId, table]] of cases.entries()) expect(seen[i], `${table} seen by ${orgId}`).toEqual([orgId]);
  }, SWEEP_TIMEOUT);

  it("shows a company with no rows nothing at all, not another company's", async () => {
    const empty = testDb!.orgs.empty;
    const seen = await limited(BUSINESS_TABLES, (table) => visibleOrgIds(empty, table));
    for (const [i, table] of BUSINESS_TABLES.entries()) expect(seen[i], table).toEqual([]);
  }, SWEEP_TIMEOUT);
});
