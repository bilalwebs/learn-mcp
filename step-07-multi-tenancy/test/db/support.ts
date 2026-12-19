import { env } from "cloudflare:workers";
import pg from "pg";
import { inject } from "vitest";
import { withDb } from "../../src/db/client";
import type { Identity } from "../../src/identity";
import type { TestDbInfo } from "../global-setup";

// Shared by the database tests. They run in the Workers runtime, so the code under test
// (the tools, withDb) is the real code, and it reaches Postgres the way the deployed
// Worker does, through the HYPERDRIVE binding.
//
// env.HYPERDRIVE would normally point at the dev database (its local connection string). Importing this
// file points it at the throwaway database the run created, and refuses to continue if
// the name is not one of ours, so a test can never read or write the dev data.

export const testDb: TestDbInfo | null = inject("testDb");

const SAFE_NAME = /^step07_test_[a-z0-9]{6,40}$/;

export function pointAtTestDatabase(): TestDbInfo {
  if (!testDb) throw new Error("No test database: DATABASE_URL was not set when the run started.");
  const name = new URL(testDb.url).pathname.slice(1);
  if (!SAFE_NAME.test(name)) throw new Error(`Refusing to run tests against database '${name}'.`);
  // `env` is the Worker's bindings object; the tools read HYPERDRIVE from it at call time.
  (env as { HYPERDRIVE?: { connectionString: string } }).HYPERDRIVE = { connectionString: testDb.url };
  if (new URL(env.HYPERDRIVE.connectionString).pathname.slice(1) !== name) throw new Error("Could not point the Worker at the test database.");
  return testDb;
}

// Point the Worker at the same throwaway database, but as the restricted role (NOBYPASSRLS,
// the connector's privileges), so row-level security really applies to everything the tools
// and the tests run. After this, sql() and the tools see only what a company is allowed to
// see; use adminSql() for fixtures and for looking at the data as the owner.
export function pointAtTestDatabaseAsRestrictedRole(): TestDbInfo {
  const info = pointAtTestDatabase();
  const login = new URL(info.restrictedUrl).username;
  if (!/^step07_matrix_[a-z0-9]{6,40}$/.test(login)) throw new Error(`Refusing to run as role '${login}'.`);
  (env as { HYPERDRIVE?: { connectionString: string } }).HYPERDRIVE = { connectionString: info.restrictedUrl };
  // The enterprise binding goes to the run's throwaway enterprise database, as the same role.
  const enterpriseName = new URL(info.enterpriseRestrictedUrl).pathname.slice(1);
  if (!SAFE_NAME.test(enterpriseName) || enterpriseName === new URL(info.url).pathname.slice(1)) {
    throw new Error(`Refusing to use '${enterpriseName}' as the enterprise test database.`);
  }
  (env as unknown as { HYPERDRIVE_ENTERPRISE?: { connectionString: string } }).HYPERDRIVE_ENTERPRISE = {
    connectionString: info.enterpriseRestrictedUrl,
  };
  return info;
}
// Run SQL as the database owner (which has BYPASSRLS on Neon), straight at the test database
// (or, with database "enterprise", at the enterprise test database), whatever the Worker's
// Hyperdrive bindings point at.
export async function adminSql<T = Record<string, unknown>>(text: string, params: unknown[] = [], database: "shared" | "enterprise" = "shared"): Promise<T[]> {
  if (!testDb) throw new Error("No test database: DATABASE_URL was not set when the run started.");
  const client = new pg.Client({ connectionString: database === "enterprise" ? testDb.enterpriseUrl : testDb.url });
  client.on("error", () => {});
  await client.connect();
  try {
    // With no parameters, the text goes as a simple query, so it may hold several statements
    // (Postgres runs them as one transaction).
    const result = params.length > 0 ? await client.query(text, params) : await client.query(text);
    return (Array.isArray(result) ? result.flatMap((r) => r.rows) : result.rows) as T[];
  } finally {
    await client.end().catch(() => {});
  }
}
export const identityFor = (orgId: string): Identity => ({ userId: `user-of-${orgId}`, orgId, role: "member" });

// Run SQL and return the rows, through the same withDb the tools use.
export async function sql<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
  return withDb(async (db) => (await db.query(text, params)).rows as T[]);
}

// Run statements that change data, then ALWAYS roll back, so the shared test database
// is never left changed and other test files can run at the same time.
export async function inRolledBackTransaction<T>(run: (db: pg.Client) => Promise<T>): Promise<T> {
  return withDb(async (db) => {
    await db.query("BEGIN");
    try {
      return await run(db);
    } finally {
      await db.query("ROLLBACK").catch(() => {});
    }
  });
}

// The code and message Postgres gives when a statement is refused, for the constraint tests.
export async function sqlState(db: pg.Client, text: string, params: unknown[] = []): Promise<string | null> {
  await db.query("SAVEPOINT attempt");
  try {
    await db.query(text, params);
    return null;
  } catch (err) {
    return (err as { code?: string }).code ?? "unknown";
  } finally {
    await db.query("ROLLBACK TO SAVEPOINT attempt").catch(() => {});
  }
}
