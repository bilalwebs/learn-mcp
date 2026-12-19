import { describe, expect, it } from "vitest";
import { adminSql, testDb } from "./support";

// scripts/migrate-all.ts (npm run db:migrate:all). The runs themselves happen in
// test/global-setup.ts, in Node, because a test here runs inside the Workers runtime and cannot
// start a process. These tests check what each run printed and left behind.

describe.skipIf(!testDb)("migrate-all across tenant databases", () => {
  const runs = () => testDb!.migrateAll;
  const names = () => testDb!.migrateAllNames;
  const sharedName = () => new URL(testDb!.url).pathname.slice(1);
  const enterpriseName = () => new URL(testDb!.enterpriseUrl).pathname.slice(1);

  it("migrates the shared database and a new tenant database with the same files", () => {
    const run = runs().fresh;
    expect(run.exitCode, run.output).toBe(0);
    expect(run.output).toContain("Migrating 2 tenant database(s).");
    // The shared database was migrated already; the new one gets all nine files.
    expect(run.output).toMatch(new RegExp(`== \\S+/${sharedName()}\\s+Found 9 migration file\\(s\\) in \\S+; 9 already applied\\.\\s+Nothing to run\\.`));
    expect(run.output).toMatch(new RegExp(`== \\S+/${names().fresh}\\s+Found 9 migration file\\(s\\) in \\S+; 0 already applied\\.`));
    expect(run.output).toContain("Done: 9 migration(s) applied.");
    expect(run.output).toContain("All 2 tenant database(s) are up to date.");
  });

  it("leaves every tenant database with the same recorded migrations", async () => {
    const recorded = async (database: "shared" | "enterprise") =>
      (await adminSql<{ filename: string; checksum: string }>("SELECT filename, checksum FROM schema_migrations ORDER BY filename", [], database));
    const shared = await recorded("shared");
    expect(shared).toHaveLength(9);
    expect(await recorded("enterprise")).toEqual(shared);
  });

  it("does nothing on a second run, and migrates a database listed twice only once", () => {
    const run = runs().rerun;
    expect(run.exitCode, run.output).toBe(0);
    // Shared, enterprise and the new one: three databases, though four entries were given.
    expect(run.output).toContain("Migrating 3 tenant database(s).");
    expect(run.output.match(new RegExp(`== \\S+/${enterpriseName()}\\b`, "g"))).toHaveLength(1);
    expect(run.output.match(/Nothing to run\./g)).toHaveLength(3);
    expect(run.output).not.toContain("Applied 0");
  });

  it("reports a database that fails, still migrates the others, and exits with an error", () => {
    const run = runs().failure;
    expect(run.exitCode).toBe(1);
    // Errors go to stderr, which the test runner captures apart from stdout, so the error is
    // matched by the database it names rather than by its place under the heading.
    expect(run.output).toMatch(new RegExp(`== \\S+/${names().missing}\\b`));
    expect(run.output).toContain(`Could not migrate: database "${names().missing}" does not exist`);
    // The database after the failed one was still checked.
    expect(run.output).toMatch(new RegExp(`== \\S+/${names().fresh}\\s+Found 9 migration file\\(s\\)`));
    expect(run.output).toMatch(new RegExp(`Failed on 1 of 3 database\\(s\\): \\S+/${names().missing}`));
  });

  it("refuses an entry that is not a connection string before migrating anything", () => {
    const run = runs().badInput;
    expect(run.exitCode).toBe(1);
    expect(run.output).toContain("TENANT_DATABASE_URLS entry 1 is not a connection string. Nothing was migrated.");
    expect(run.output).not.toContain("Found ");
  });

  it("never prints a connection string or password", () => {
    const password = decodeURIComponent(new URL(testDb!.url).password);
    expect(password.length).toBeGreaterThan(0);
    for (const run of Object.values(runs())) {
      expect(run.output).not.toContain(password);
      expect(run.output).not.toMatch(/postgres(ql)?:\/\//);
    }
  });
});
