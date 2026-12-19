import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import pg from "pg";
import type { TestProject } from "vitest/node";

// The test database is owned by the test run.
//
// Before any test starts, this file (which runs in Node, once) creates a brand new
// database on the same Neon project, named step07_test_<random>. It then applies the
// real migrations with the real runner (scripts/migrate.ts) and loads the real seed
// script (scripts/seed.ts) into two test companies, exactly as a learner would. When
// the run ends, it drops the database. No mock, and nothing in the dev or step-07
// branches is read or changed.
//
// It needs a DATABASE_URL (from .dev.vars or the environment) whose role may create
// databases. Only its host, user and password are used: the database name is replaced.
// Without one, the database tests are skipped and a warning says why.

export interface RunResult {
  exitCode: number;
  // Everything the script printed (the SSL warning from pg is harmless noise).
  output: string;
}

export interface TestDbInfo {
  url: string;
  name: string;
  // The test companies. alpha and beta are seeded with the demo data; beta's first
  // customer is renamed so a leak between them is visible. empty has no data.
  // conflict already has its own customer with id 1, so seeding it must be refused.
  orgs: { alpha: string; beta: string; empty: string; conflict: string };
  migrateFirst: RunResult;
  migrateSecond: RunResult;
  seedAlpha: RunResult;
  // How many staging.flat_sales rows company alpha had right after the seed script ran.
  alphaFlatRowsAfterSeed: number;
  seedAlphaAgain: RunResult;
  seedBeta: RunResult;
  seedDemoAsTarget: RunResult;
  seedBadId: RunResult;
  seedConflict: RunResult;
  // A login role without BYPASSRLS that has the connector's privileges (it is a member of
  // connector). The tests that check row-level security connect as it, so the policies really
  // apply to them. The owner role used elsewhere in the tests has BYPASSRLS on Neon, so it would
  // see every company whatever the policies say.
  restrictedUrl: string;
  // A second throwaway database standing in for an enterprise company's own database
  // (stockroom_enterprise in production), with the same migrations. Owner and restricted-role URLs.
  enterpriseUrl: string;
  enterpriseRestrictedUrl: string;
  // scripts/migrate-all.ts (npm run db:migrate:all), run in four ways:
  //   fresh:    the migrated shared database and a new, empty tenant database
  //   rerun:    every database again, with the enterprise database listed twice
  //   failure:  a tenant database that does not exist, followed by one that does
  //   badInput: a tenant entry that is not a connection string
  migrateAll: { fresh: RunResult; rerun: RunResult; failure: RunResult; badInput: RunResult };
  // The database names the migrate-all reports should mention.
  migrateAllNames: { fresh: string; missing: string };
  // seed.ts run as a role that row-level security applies to, for a company of its own.
  seedUnderRls: RunResult;
  seededUnderRlsOrg: string;
}

declare module "vitest" {
  export interface ProvidedContext {
    testDb: TestDbInfo | null;
  }
}

const ROOT = path.resolve(import.meta.dirname, "..");
// The test database name is generated here and checked against this pattern before it
// is ever put into SQL, because a database name cannot be a query parameter.
const TEST_DB_PATTERN = /^step07_test_[a-z0-9]{6,40}$/;

function baseUrl(): string | undefined {
  if (!process.env.DATABASE_URL) {
    try {
      process.loadEnvFile(path.join(ROOT, ".dev.vars"));
    } catch {
      // No .dev.vars: handled by the caller.
    }
  }
  return process.env.DATABASE_URL;
}

function urlForDatabase(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

// Run one of the project's scripts as a learner would: with tsx, with DATABASE_URL
// pointing at the test database. TENANT_DATABASE_URLS is always set explicitly (empty unless
// given), so a real value loaded from .dev.vars can never reach a test run.
function runScript(script: string, args: string[], databaseUrl: string, tenantDatabaseUrls = ""): RunResult {
  const tsx = path.join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
  const result = spawnSync(process.execPath, [tsx, path.join("scripts", script), ...args], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL: databaseUrl, TENANT_DATABASE_URLS: tenantDatabaseUrls },
    encoding: "utf8",
    timeout: 120_000,
  });
  return { exitCode: result.status ?? -1, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

// Run `run` as one company: a transaction with app.tenant_id set for it, the way forTenant does.
// Row-level security shows the statements inside only that company's rows.
async function inCompany<T>(url: string, orgId: string, run: (db: pg.Client) => Promise<T>): Promise<T> {
  return withClient(url, async (db) => {
    await db.query("BEGIN");
    try {
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const result = await run(db);
      await db.query("COMMIT");
      return result;
    } catch (err) {
      await db.query("ROLLBACK").catch(() => {});
      throw err;
    }
  });
}
function urlWithLogin(url: string, user: string, password: string): string {
  const u = new URL(url);
  u.username = user;
  u.password = password;
  return u.toString();
}
const ROLE_PATTERN = /^step07_(matrix|seeder)_[a-z0-9]{6,40}$/;
const BUSINESS_TABLES = [
  "public.customers",
  "public.categories",
  "public.products",
  "public.orders",
  "public.order_items",
  "staging.flat_sales",
  "staging.sales_1nf",
  "staging.customers_2nf",
  "staging.products_2nf",
  "staging.orders_2nf",
  "staging.order_items_2nf",
];
async function withClient<T>(url: string, run: (db: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  client.on("error", () => {});
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end().catch(() => {});
  }
}

export default async function setup(project: TestProject): Promise<(() => Promise<void>) | void> {
  const base = baseUrl();
  if (!base) {
    console.warn("\n[test-db] DATABASE_URL is not set, so the database tests are SKIPPED. Add it to .dev.vars.\n");
    project.provide("testDb", null);
    return;
  }

  const name = `step07_test_${randomBytes(6).toString("hex")}`;
  const enterpriseName = `step07_test_${randomBytes(6).toString("hex")}`;
  // A third, empty database for the migrate-all tests, and the name of one that is never created.
  const freshTenantName = `step07_test_${randomBytes(6).toString("hex")}`;
  const missingTenantName = `step07_test_${randomBytes(6).toString("hex")}`;
  for (const n of [name, enterpriseName, freshTenantName, missingTenantName]) {
    if (!TEST_DB_PATTERN.test(n)) throw new Error("generated an unsafe test database name");
  }
  const url = urlForDatabase(base, name);
  const enterpriseUrl = urlForDatabase(base, enterpriseName);
  const orgs = { alpha: "org-alpha", beta: "org-beta", empty: "org-empty", conflict: "org-conflict" };

  const suffix = randomBytes(6).toString("hex");
  const matrixRole = `step07_matrix_${suffix}`;
  const seederRole = `step07_seeder_${suffix}`;
  if (!ROLE_PATTERN.test(matrixRole) || !ROLE_PATTERN.test(seederRole)) throw new Error("generated an unsafe role name");

  const drop = async () => {
    await withClient(base, (db) => db.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`));
    await withClient(base, (db) => db.query(`DROP DATABASE IF EXISTS "${enterpriseName}" WITH (FORCE)`));
    await withClient(base, (db) => db.query(`DROP DATABASE IF EXISTS "${freshTenantName}" WITH (FORCE)`));
    // The test roles own nothing, so they can go once the database does.
    await withClient(base, async (db) => {
      await db.query(`DROP ROLE IF EXISTS "${matrixRole}"`);
      await db.query(`DROP ROLE IF EXISTS "${seederRole}"`);
    });
  };

  await withClient(base, (db) => db.query(`CREATE DATABASE "${name}"`));
  try {
    await withClient(base, (db) => db.query(`CREATE DATABASE "${enterpriseName}"`));
    const migrateFirst = runScript("migrate.ts", [], url);
    const migrateSecond = runScript("migrate.ts", [], url);
    // The enterprise stand-in gets the same numbered migrations, as every tenant database must.
    const migrateEnterprise = runScript("migrate.ts", [], enterpriseUrl);
    if (migrateEnterprise.exitCode !== 0) throw new Error(`migrating the enterprise test database failed:\n${migrateEnterprise.output}`);

    // migrate-all across tenant databases. The shared and enterprise test databases are
    // migrated already; the fresh one is empty; the missing one is never created.
    await withClient(base, (db) => db.query(`CREATE DATABASE "${freshTenantName}"`));
    const freshTenantUrl = urlForDatabase(base, freshTenantName);
    const missingTenantUrl = urlForDatabase(base, missingTenantName);
    const migrateAll = {
      fresh: runScript("migrate-all.ts", [], url, freshTenantUrl),
      rerun: runScript("migrate-all.ts", [], url, `${enterpriseUrl}, ${freshTenantUrl}, ${enterpriseUrl}`),
      failure: runScript("migrate-all.ts", [], url, `${missingTenantUrl},${freshTenantUrl}`),
      badInput: runScript("migrate-all.ts", [], url, "not-a-connection-string"),
    };

    // A company that already has its own data with the demo's ids: seeding must refuse it.
    await withClient(url, (db) =>
      db.query(
        `INSERT INTO public.customers (org_id, customer_id, customer_name, customer_email, customer_city)
         VALUES ($1, 1, 'Someone Else', 'someone@else.example', 'Multan')`,
        [orgs.conflict],
      ),
    );

    const seedAlpha = runScript("seed.ts", [orgs.alpha], url);
    const alphaFlatRowsAfterSeed = await inCompany(url, orgs.alpha, async (db) =>
      (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM staging.flat_sales WHERE org_id = $1", [orgs.alpha])).rows[0]!.n,
    );
    const seedAlphaAgain = runScript("seed.ts", [orgs.alpha], url);
    const seedBeta = runScript("seed.ts", [orgs.beta], url);
    const seedDemoAsTarget = runScript("seed.ts", ["demo-org"], url);
    const seedBadId = runScript("seed.ts", ["bad id!"], url);
    const seedConflict = runScript("seed.ts", [orgs.conflict], url);

    await inCompany(url, orgs.beta, async (db) => {
      // Make company beta recognisable in any result it could leak into, in the final
      // tables and in the spreadsheet table that the seed script also copied.
      await db.query(`UPDATE public.customers SET customer_name = 'Beta Only Ltd' WHERE org_id = $1 AND customer_id = 1`, [orgs.beta]);
      await db.query(`UPDATE staging.flat_sales SET customer_name = 'Beta Only Ltd' WHERE org_id = $1 AND customer_name = 'Amina Khan'`, [orgs.beta]);
    });

    // Two login roles that row-level security applies to (NOBYPASSRLS). Their names are
    // checked against ROLE_PATTERN above and their passwords are random hex, so putting them
    // in the statement text is safe (a role name and a password cannot be query parameters).
    const matrixPassword = randomBytes(16).toString("hex");
    const seederPassword = randomBytes(16).toString("hex");
    await withClient(base, async (db) => {
      await db.query(`CREATE ROLE "${matrixRole}" LOGIN NOBYPASSRLS PASSWORD '${matrixPassword}'`);
      await db.query(`GRANT connector TO "${matrixRole}"`);
      await db.query(`CREATE ROLE "${seederRole}" LOGIN NOBYPASSRLS PASSWORD '${seederPassword}'`);
    });
    // The seeder can read and insert business rows, as the owner does when it seeds, but unlike
    // the owner it is subject to row-level security: it proves the seed script sets the company.
    await withClient(url, async (db) => {
      await db.query(`GRANT USAGE ON SCHEMA staging TO "${seederRole}"`);
      await db.query(`GRANT SELECT, INSERT ON ${BUSINESS_TABLES.join(", ")} TO "${seederRole}"`);
    });
    const seededUnderRlsOrg = "org-seeded-rls";
    const seedUnderRls = runScript("seed.ts", [seededUnderRlsOrg], urlWithLogin(url, seederRole, seederPassword));
    const restrictedUrl = urlWithLogin(url, matrixRole, matrixPassword);
    // The restricted role is a member of connector, whose grants migration 0006 also made in the
    // enterprise database, so it reaches that database the way the Worker's connector does.
    const enterpriseRestrictedUrl = urlWithLogin(enterpriseUrl, matrixRole, matrixPassword);

    const info: TestDbInfo = {
      url,
      name,
      orgs,
      migrateFirst,
      migrateSecond,
      seedAlpha,
      alphaFlatRowsAfterSeed,
      seedAlphaAgain,
      seedBeta,
      seedDemoAsTarget,
      seedBadId,
      seedConflict,
      restrictedUrl,
      enterpriseUrl,
      enterpriseRestrictedUrl,
      migrateAll,
      migrateAllNames: { fresh: freshTenantName, missing: missingTenantName },
      seedUnderRls,
      seededUnderRlsOrg,
    };
    project.provide("testDb", info);
  } catch (err) {
    await drop().catch(() => {});
    throw err;
  }

  return drop;
}
