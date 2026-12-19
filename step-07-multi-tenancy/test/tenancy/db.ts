import { env } from "cloudflare:workers";
import type pg from "pg";
import { expect } from "vitest";
import { withConnection } from "../../src/db/client";
import { forTenant } from "../../src/db/tenant";
import { adminSql, testDb } from "../db/support";

// Database helpers and assertions for the cross-tenant suite. Two ways in:
//   - as the Worker: forTenant and the restricted role (no BYPASSRLS), after seedNeon has
//     pointed the Hyperdrive bindings at the throwaway databases, so row-level security applies;
//   - as the owner: adminSql (BYPASSRLS), to see where rows really are.

export type Database = "shared" | "enterprise";

// The business tables that carry org_id, with forced row-level security (migrations 0007-0009).
export const BUSINESS_TABLES = ["categories", "products", "customers", "orders", "order_items", "company_settings"] as const;

// The names of the run's two throwaway databases.
export function databaseName(database: Database): string {
  if (!testDb) throw new Error("No test database for this run.");
  return new URL(database === "shared" ? testDb.url : testDb.enterpriseUrl).pathname.slice(1);
}

// The owner's login role on a database (it has BYPASSRLS on Neon).
export function ownerRole(database: Database): string {
  if (!testDb) throw new Error("No test database for this run.");
  return new URL(database === "shared" ? testDb.url : testDb.enterpriseUrl).username;
}

// Which database a company's queries reach through the router, by asking Postgres.
export async function databaseOf(orgId: string): Promise<Database> {
  const name = await forTenant({ orgId }, async (db) => (await db.query<{ d: string }>("SELECT current_database() AS d")).rows[0]!.d, { readOnly: true });
  if (name === databaseName("shared")) return "shared";
  if (name === databaseName("enterprise")) return "enterprise";
  throw new Error(`a company's queries reached an unknown database: ${name}`);
}

// The org_id values a company can see in a table through forTenant, with NO WHERE clause, so
// only row-level security limits them.
export async function visibleOrgIds(orgId: string, table: (typeof BUSINESS_TABLES)[number]): Promise<string[]> {
  return forTenant(
    { orgId },
    async (db) => (await db.query<{ org_id: string }>(`SELECT DISTINCT org_id FROM public.${table} ORDER BY 1`)).rows.map((r) => r.org_id),
    { readOnly: true },
  );
}

// Where a row really is, seen by the owner: how many rows match in each database.
export async function rowsInEachDatabase(sql: string, params: unknown[]): Promise<Record<Database, number>> {
  const count = async (database: Database) => (await adminSql(sql, params, database)).length;
  return { shared: await count("shared"), enterprise: await count("enterprise") };
}

// A connection straight to one database as the restricted role (the Worker's privileges).
export function asRestrictedRole<T>(database: Database, run: (db: pg.Client) => Promise<T>): Promise<T> {
  const binding = database === "shared" ? env.HYPERDRIVE : (env as unknown as { HYPERDRIVE_ENTERPRISE: { connectionString: string } }).HYPERDRIVE_ENTERPRISE;
  return withConnection(binding.connectionString, run);
}

// A transaction as the restricted role that is ALWAYS rolled back, with a company set for it
// as forTenant sets it (or none, with orgId null).
export function inRolledBackTransaction<T>(database: Database, orgId: string | null, run: (db: pg.Client) => Promise<T>): Promise<T> {
  return asRestrictedRole(database, async (db) => {
    await db.query("BEGIN");
    try {
      if (orgId !== null) await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      return await run(db);
    } finally {
      await db.query("ROLLBACK").catch(() => {});
    }
  });
}

// The SQLSTATE of a statement run in a savepoint (after an optional setup statement such as a
// SET), or null if it ran. The savepoint undoes the statement and the setup either way.
// Must be called inside a transaction.
export async function sqlStateOf(db: pg.Client, statement: string, params: unknown[] = [], setup?: string): Promise<string | null> {
  await db.query("SAVEPOINT tenancy_attempt");
  try {
    if (setup) await db.query(setup);
    await db.query(statement, params);
    return null;
  } catch (err) {
    return (err as { code?: string }).code ?? "unknown";
  } finally {
    await db.query("ROLLBACK TO SAVEPOINT tenancy_attempt").catch(() => {});
  }
}

// SQLSTATE 42501: insufficient privilege, including a row refused by a row-level security policy.
export const PERMISSION_DENIED = "42501";

// ---------------------------------------------------------------- assertions

// Every org_id in a list of rows is the expected company.
export function expectOnlyCompany(orgIds: readonly string[], orgId: string, what = "rows"): void {
  for (const id of orgIds) expect(id, `${what} of another company`).toBe(orgId);
}

// A reply (or any text) mentions none of the given markers: another company's names, IDs or a decoy.
export function expectNoneOf(text: string, markers: readonly string[], what = "the reply"): void {
  for (const marker of markers) expect(text, `${what} contains '${marker}'`).not.toContain(marker);
}

// A reply mentions all of the given markers: the caller's own data, so the call really returned rows.
export function expectAllOf(text: string, markers: readonly string[], what = "the reply"): void {
  for (const marker of markers) expect(text, `${what} is missing '${marker}'`).toContain(marker);
}
