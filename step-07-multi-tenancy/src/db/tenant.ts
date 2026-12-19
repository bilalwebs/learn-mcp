import type pg from "pg";
import { withConnection } from "./client";
import { dedicatedConnectionString, readPlacement, sharedConnectionString, type TenantPlacement } from "./router";

// The one way a tool talks to the business database.
//
// forTenant finds the company's database (through the tenant router, router.ts), opens a
// transaction there, tells Postgres which company this call is for, runs the tool's queries,
// and commits. Row-level security (migrations 0007 and 0008) then lets those queries see and
// write only that company's rows, even if a query forgets its own `org_id` filter, on the
// shared database and on a dedicated one alike.
//
// The company is set with set_config('app.tenant_id', $1, true). The `true` makes it last
// for this transaction only, so a pooled connection never carries one call's company into
// the next call (book lesson 19.9). The company comes from the verified token (ctx.orgId),
// never from a tool argument, and it is passed as a parameter, never joined into SQL text.
//
// Tools never know which tier a company is on: the same forTenant call reaches the shared
// database or the company's own one.
//
// Nothing else in src/ opens a connection or a transaction: tools never import the driver
// or withDb. test/db/query-check.test.ts fails if one does.
export interface TenantContext {
  orgId: string;
}

export interface TenantOptions {
  // Run the whole transaction READ ONLY, so a read tool could not change data even by mistake.
  readOnly?: boolean;
}

// One transaction for one company on one database: begin, set the company, run, commit.
async function inCompanyTransaction<T>(db: pg.Client, orgId: string, readOnly: boolean, run: (db: pg.Client) => Promise<T>): Promise<T> {
  await db.query(readOnly ? "BEGIN READ ONLY" : "BEGIN");
  try {
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    // A statement that takes longer than this is a mistake, not a report.
    await db.query("SET LOCAL statement_timeout = '5s'");
    const result = await run(db);
    await db.query("COMMIT");
    return result;
  } catch (err) {
    // A failed rollback must not hide the error that caused it.
    await db.query("ROLLBACK").catch(() => {});
    throw err;
  }
}

export async function forTenant<T>(ctx: TenantContext, run: (db: pg.Client) => Promise<T>, options: TenantOptions = {}): Promise<T> {
  // Fail closed: with no company there is nothing to scope the queries to.
  if (typeof ctx.orgId !== "string" || ctx.orgId.length === 0) {
    throw new Error("forTenant needs the company id from the verified token");
  }
  const readOnly = options.readOnly ?? false;

  // Start on the shared database, which holds the tenants table. For a shared-tier company,
  // which is nearly every company, the tool's queries then run in this same transaction, so
  // routing costs one small query and no extra connection.
  const shared = await withConnection(sharedConnectionString(), (db) =>
    inCompanyTransaction(db, ctx.orgId, readOnly, async (tx): Promise<{ ran: true; value: T } | { ran: false; placement: TenantPlacement }> => {
      const placement = await readPlacement(tx, ctx.orgId);
      if (placement.tier === "shared") return { ran: true, value: await run(tx) };
      return { ran: false, placement };
    }),
  );
  if (shared.ran) return shared.value;

  // An enterprise company: its data lives in its own database. The router fails closed if
  // that database is not configured, so the queries never land on the shared one instead.
  return withConnection(dedicatedConnectionString(shared.placement), (db) => inCompanyTransaction(db, ctx.orgId, readOnly, run));
}

// What is safe to write to a log about a failed database call: the kind of error, its
// SQLSTATE code and Postgres's short message. Never the error's `detail` (which holds the
// values of the row involved, for example "Key (org_id, customer_id)=(acme, 1) already
// exists") and never the statement's parameters.
export function describeDbError(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as { code?: string }).code;
    return `${err.name}${code ? ` (SQLSTATE ${code})` : ""}: ${err.message}`;
  }
  return "unknown error";
}
