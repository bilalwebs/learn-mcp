import { env } from "cloudflare:workers";
import type pg from "pg";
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

const SAFE_NAME = /^step06_test_[a-z0-9]{6,40}$/;

export function pointAtTestDatabase(): TestDbInfo {
  if (!testDb) throw new Error("No test database: DATABASE_URL was not set when the run started.");
  const name = new URL(testDb.url).pathname.slice(1);
  if (!SAFE_NAME.test(name)) throw new Error(`Refusing to run tests against database '${name}'.`);
  // `env` is the Worker's bindings object; the tools read HYPERDRIVE from it at call time.
  (env as { HYPERDRIVE?: { connectionString: string } }).HYPERDRIVE = { connectionString: testDb.url };
  if (new URL(env.HYPERDRIVE.connectionString).pathname.slice(1) !== name) throw new Error("Could not point the Worker at the test database.");
  return testDb;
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
