import type pg from "pg";
import { withDb } from "./client";

// The one way a tool talks to the business database.
//
// forTenant opens a transaction, tells Postgres which company this call is for, runs the
// tool's queries, and commits. Row-level security (migration 0007) then lets those queries
// see and write only that company's rows, even if a query forgets its own `org_id` filter.
//
// The company is set with set_config('app.tenant_id', $1, true). The `true` makes it last
// for this transaction only, so a pooled connection never carries one call's company into
// the next call (book lesson 19.9). The company comes from the verified token (ctx.orgId),
// never from a tool argument, and it is passed as a parameter, never joined into SQL text.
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

export async function forTenant<T>(ctx: TenantContext, run: (db: pg.Client) => Promise<T>, options: TenantOptions = {}): Promise<T> {
  // Fail closed: with no company there is nothing to scope the queries to.
  if (typeof ctx.orgId !== "string" || ctx.orgId.length === 0) {
    throw new Error("forTenant needs the company id from the verified token");
  }
  return withDb(async (db) => {
    await db.query(options.readOnly ? "BEGIN READ ONLY" : "BEGIN");
    try {
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [ctx.orgId]);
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
  });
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
