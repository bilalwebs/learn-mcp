import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import pg from "pg";
import type { TestProject } from "vitest/node";

// The test database is owned by the test run.
//
// Before any test starts, this file (which runs in Node, once) creates a brand new
// database on the same Neon project, named step05_test_<random>. It then applies the
// real migrations with the real runner (scripts/migrate.ts) and loads the real seed
// script (scripts/seed.ts) into two test companies, exactly as a learner would. When
// the run ends, it drops the database. No mock, and nothing in the dev or step-05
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
}

declare module "vitest" {
  export interface ProvidedContext {
    testDb: TestDbInfo | null;
  }
}

const ROOT = path.resolve(import.meta.dirname, "..");
// The test database name is generated here and checked against this pattern before it
// is ever put into SQL, because a database name cannot be a query parameter.
const TEST_DB_PATTERN = /^step05_test_[a-z0-9]{6,40}$/;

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
// pointing at the test database.
function runScript(script: string, args: string[], databaseUrl: string): RunResult {
  const tsx = path.join(ROOT, "node_modules", "tsx", "dist", "cli.mjs");
  const result = spawnSync(process.execPath, [tsx, path.join("scripts", script), ...args], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    encoding: "utf8",
    timeout: 120_000,
  });
  return { exitCode: result.status ?? -1, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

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

  const name = `step05_test_${randomBytes(6).toString("hex")}`;
  if (!TEST_DB_PATTERN.test(name)) throw new Error("generated an unsafe test database name");
  const url = urlForDatabase(base, name);
  const orgs = { alpha: "org-alpha", beta: "org-beta", empty: "org-empty", conflict: "org-conflict" };

  const drop = async () => {
    await withClient(base, (db) => db.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`));
  };

  await withClient(base, (db) => db.query(`CREATE DATABASE "${name}"`));
  try {
    const migrateFirst = runScript("migrate.ts", [], url);
    const migrateSecond = runScript("migrate.ts", [], url);

    // A company that already has its own data with the demo's ids: seeding must refuse it.
    await withClient(url, (db) =>
      db.query(
        `INSERT INTO public.customers (org_id, customer_id, customer_name, customer_email, customer_city)
         VALUES ($1, 1, 'Someone Else', 'someone@else.example', 'Multan')`,
        [orgs.conflict],
      ),
    );

    const seedAlpha = runScript("seed.ts", [orgs.alpha], url);
    const alphaFlatRowsAfterSeed = await withClient(url, async (db) =>
      (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM staging.flat_sales WHERE org_id = $1", [orgs.alpha])).rows[0]!.n,
    );
    const seedAlphaAgain = runScript("seed.ts", [orgs.alpha], url);
    const seedBeta = runScript("seed.ts", [orgs.beta], url);
    const seedDemoAsTarget = runScript("seed.ts", ["demo-org"], url);
    const seedBadId = runScript("seed.ts", ["bad id!"], url);
    const seedConflict = runScript("seed.ts", [orgs.conflict], url);

    await withClient(url, async (db) => {
      // Make company beta recognisable in any result it could leak into, in the final
      // tables and in the spreadsheet table that the seed script also copied.
      await db.query(`UPDATE public.customers SET customer_name = 'Beta Only Ltd' WHERE org_id = $1 AND customer_id = 1`, [orgs.beta]);
      await db.query(`UPDATE staging.flat_sales SET customer_name = 'Beta Only Ltd' WHERE org_id = $1 AND customer_name = 'Amina Khan'`, [orgs.beta]);
    });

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
    };
    project.provide("testDb", info);
  } catch (err) {
    await drop().catch(() => {});
    throw err;
  }

  return drop;
}
