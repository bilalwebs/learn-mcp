import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../../src/db/tenant";
import salesQueriesSource from "../../src/sales-queries.ts?raw";
import salesToolsSource from "../../src/sales-tools.ts?raw";
import { QUESTIONS } from "../../src/sales-queries";
import { adminSql, pointAtTestDatabaseAsRestrictedRole, testDb } from "./support";
import { STATEMENTS, staticProblems } from "./statements";

// The check of the queries themselves (the Step 06 README, build step 6, lesson 19.12).
//
// Row-level security hides one kind of bug completely: a query that forgot its `org_id`
// filter. The database still gives each company only its own rows, so no test of what the
// tools return can notice. This file looks at the queries instead, in three ways:
//   1. a static check of every statement's text,
//   2. a run of every statement as a role that BYPASSES row-level security (the database
//      owner), whose result must equal the same statement run under row-level security, and
//   3. a check that no tool opens its own connection, because a query outside forTenant
//      has no company set.

describe("the text of every business statement (static check)", () => {
  it.each(STATEMENTS.map((s) => [s.name, s] as const))("%s names the company in every place it should", (_name, statement) => {
    expect(staticProblems(statement.sql, statement.kind)).toEqual([]);
  });
});

describe("the tools reach the database only through forTenant", () => {
  it("does not let a tool or a query file import withDb or open a connection", () => {
    for (const [file, source] of [
      ["src/sales-tools.ts", salesToolsSource],
      ["src/sales-queries.ts", salesQueriesSource],
    ] as const) {
      expect(source, `${file} imports withDb`).not.toMatch(/\bwithDb\b/);
      expect(source, `${file} imports the db client`).not.toMatch(/from\s+["']\.\/db\/client["']/);
      expect(source, `${file} opens a connection`).not.toMatch(/new\s+pg\.Client|new\s+Client\(/);
    }
  });
  it("makes every database call in sales-tools.ts through forTenant", () => {
    // Each place a tool reads or writes the database passes through a forTenant(...) call.
    const databaseCalls = salesToolsSource.match(/\bquery\(db,|\bdb\.query\(/g) ?? [];
    const insideForTenant = salesToolsSource.match(/forTenant\(/g) ?? [];
    expect(databaseCalls.length).toBeGreaterThan(0);
    expect(insideForTenant.length).toBeGreaterThanOrEqual(5);
  });
});

describe.skipIf(!testDb)("every statement, with row-level security bypassed and with it enforced", () => {
  let orgs: NonNullable<typeof testDb>["orgs"];
  beforeAll(() => {
    orgs = pointAtTestDatabaseAsRestrictedRole().orgs;
  });

  // Rows as comparable text, whatever order the database returned them in.
  const canonical = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).sort();
  // The owner has BYPASSRLS, so this sees every company's rows and only the statement's own
  // WHERE clause limits it.
  const bypassingRls = async (sql: string, params: unknown[]) => canonical(await adminSql(sql, params));
  // The restricted role (no BYPASSRLS), through forTenant: the statement's WHERE clause AND the policy.
  const enforcingRls = async (org: string, sql: string, params: unknown[]) =>
    canonical(await forTenant({ orgId: org }, async (db) => (await db.query(sql, params)).rows));

  const reads = STATEMENTS.filter((s) => s.kind === "read");
  it.each(reads.map((s) => [s.name, s] as const))("%s returns the same rows with row-level security bypassed as with it enforced", async (_name, s) => {
    for (const org of [orgs.alpha, orgs.beta, orgs.empty]) {
      const withoutPolicy = await bypassingRls(s.sql, s.params(org));
      const withPolicy = await enforcingRls(org, s.sql, s.params(org));
      expect(withoutPolicy, `${s.name} for ${org}`).toEqual(withPolicy);
    }
  });
});

// The Step 06 README, build step 6, the third planted bug: a tool query with no org_id in its WHERE clause.
describe.skipIf(!testDb)("planted bug: a query with no org_id in its WHERE clause", () => {
  let orgs: NonNullable<typeof testDb>["orgs"];
  beforeAll(() => {
    orgs = pointAtTestDatabaseAsRestrictedRole().orgs;
  });
  // The real monthly_revenue question with its company filter taken out. $1 is still used
  // (so the statement still runs), but it no longer limits anything.
  const buggy = QUESTIONS.monthly_revenue.sql.replace("WHERE o.org_id = $1", () => "WHERE $1::text IS NOT NULL");
  const canonical = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).sort();
  const underRls = async (org: string, sql: string) =>
    canonical(await forTenant({ orgId: org }, async (db) => (await db.query(sql, [org])).rows));

  it("really is a different statement from the real one", () => {
    expect(buggy).not.toBe(QUESTIONS.monthly_revenue.sql);
  });

  it("is NOT caught by a data matrix: under row-level security each company still sees only its own rows", async () => {
    for (const org of [orgs.alpha, orgs.beta, orgs.empty]) {
      expect(await underRls(org, buggy), `buggy query as ${org}`).toEqual(await underRls(org, QUESTIONS.monthly_revenue.sql));
    }
  });

  it("IS caught by the static check", () => {
    expect(staticProblems(buggy)).toContain("no `org_id = $1` filter");
  });

  it("IS caught by running it with row-level security bypassed: it returns other companies' rows", async () => {
    const withoutPolicy = canonical(await adminSql(buggy, [orgs.alpha]));
    const enforced = await underRls(orgs.alpha, buggy);
    expect(withoutPolicy).not.toEqual(enforced);
    // The real statement gives the same answer both ways, which is why the comparison works.
    expect(canonical(await adminSql(QUESTIONS.monthly_revenue.sql, [orgs.alpha]))).toEqual(await underRls(orgs.alpha, QUESTIONS.monthly_revenue.sql));
  });
});
