import { env } from "cloudflare:workers";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withConnection } from "../../src/db/client";
import { forTenant } from "../../src/db/tenant";
import { testDb } from "../db/support";
import { cleanNeon, seedNeon, tenancyCompanies } from "./fixtures";

// Row-level security on BOTH databases (README build step 7), as the restricted role, which
// has the Worker's privileges and no BYPASSRLS. A cross-tenant suite has to show that the
// database itself keeps companies apart, not only the queries, and that the Worker's role
// cannot switch that off.

const c = tenancyCompanies("rls");
const BUSINESS_TABLES = ["categories", "products", "customers", "orders", "order_items", "company_settings"];

type Database = "shared" | "enterprise";

// A connection to one database as the restricted role (the bindings point there after seedNeon).
function onDatabase<T>(database: Database, run: (db: pg.Client) => Promise<T>): Promise<T> {
  const binding = database === "shared" ? env.HYPERDRIVE : (env as unknown as { HYPERDRIVE_ENTERPRISE: { connectionString: string } }).HYPERDRIVE_ENTERPRISE;
  return withConnection(binding.connectionString, run);
}

// A transaction that is always rolled back, with an optional company set for it.
function inTransaction<T>(database: Database, orgId: string | null, run: (db: pg.Client) => Promise<T>): Promise<T> {
  return onDatabase(database, async (db) => {
    await db.query("BEGIN");
    try {
      if (orgId !== null) await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      return await run(db);
    } finally {
      await db.query("ROLLBACK").catch(() => {});
    }
  });
}

// The SQLSTATE of a statement run inside a savepoint, together with any SET before it, or
// null if it ran. The savepoint also undoes the SET.
async function stateOf(db: pg.Client, setup: string | null, statement: string, params: unknown[] = []): Promise<string | null> {
  await db.query("SAVEPOINT attempt");
  try {
    if (setup) await db.query(setup);
    await db.query(statement, params);
    return null;
  } catch (err) {
    return (err as { code?: string }).code ?? "unknown";
  } finally {
    await db.query("ROLLBACK TO SAVEPOINT attempt").catch(() => {});
  }
}

const OWN = { shared: () => c.shared, enterprise: () => c.enterprise } as const;
const OTHER = { shared: () => c.enterprise, enterprise: () => c.shared } as const;

describe.skipIf(!testDb)("row-level security on the shared and the enterprise database", () => {
  beforeAll(async () => {
    await seedNeon(c);
  }, 120_000);

  afterAll(async () => {
    await cleanNeon(c);
  });

  for (const database of ["shared", "enterprise"] as const) {
    describe(`the ${database} database`, () => {
      it("forces row-level security on every business table, with a policy on app.tenant_id", async () => {
        await onDatabase(database, async (db) => {
          const tables = await db.query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
            "SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relname = ANY($1)",
            [BUSINESS_TABLES],
          );
          expect(tables.rows.map((t) => t.relname).sort()).toEqual([...BUSINESS_TABLES].sort());
          for (const t of tables.rows) expect([t.relname, t.relrowsecurity, t.relforcerowsecurity]).toEqual([t.relname, true, true]);
          const policies = await db.query<{ tablename: string; qual: string | null; with_check: string | null }>(
            "SELECT tablename, qual, with_check FROM pg_policies WHERE schemaname = 'public' AND tablename = ANY($1)",
            [BUSINESS_TABLES],
          );
          for (const table of BUSINESS_TABLES) {
            const forTable = policies.rows.filter((p) => p.tablename === table);
            expect(forTable.length, table).toBeGreaterThan(0);
            for (const p of forTable) {
              expect(p.qual ?? "", `${table} USING`).toMatch(/org_id.*app\.tenant_id/s);
              expect(p.with_check ?? p.qual ?? "", `${table} WITH CHECK`).toMatch(/org_id.*app\.tenant_id/s);
            }
          }
        });
      });

      it("connects as a role without BYPASSRLS", async () => {
        const rows = await onDatabase(database, async (db) => (await db.query<{ rolbypassrls: boolean; rolsuper: boolean }>("SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user")).rows);
        expect(rows).toEqual([{ rolbypassrls: false, rolsuper: false }]);
      });

      it("forTenant sets app.tenant_id to the company for its transaction", async () => {
        const company = OWN[database]();
        const seen = await forTenant({ orgId: company.orgId }, async (db) => (await db.query<{ t: string }>("SELECT current_setting('app.tenant_id', true) AS t")).rows[0]!.t, {
          readOnly: true,
        });
        expect(seen).toBe(company.orgId);
      });

      it("keeps app.tenant_id for one transaction only, so a reused connection carries no company", async () => {
        const company = OWN[database]();
        const after = await onDatabase(database, async (db) => {
          await db.query("BEGIN");
          await db.query("SELECT set_config('app.tenant_id', $1, true)", [company.orgId]);
          await db.query("COMMIT");
          return (await db.query<{ t: string | null }>("SELECT current_setting('app.tenant_id', true) AS t")).rows[0]!.t;
        });
        expect(after ?? "").toBe("");
      });

      it("filters every table on org_id: a query with no WHERE clause sees only the company set", async () => {
        const company = OWN[database]();
        await inTransaction(database, company.orgId, async (db) => {
          for (const table of BUSINESS_TABLES) {
            const orgIds = (await db.query<{ org_id: string }>(`SELECT DISTINCT org_id FROM public.${table}`)).rows.map((r) => r.org_id);
            for (const id of orgIds) expect(id, table).toBe(company.orgId);
          }
          const customers = (await db.query<{ customer_name: string }>("SELECT customer_name FROM public.customers")).rows.map((r) => r.customer_name);
          expect(customers).toContain(company.customer);
          expect(customers.join(" ")).not.toMatch(/DECOY|Amina Khan|Beta Only Ltd/);
        });
      });

      it("shows nothing at all when no company is set (it fails closed)", async () => {
        await inTransaction(database, null, async (db) => {
          for (const table of BUSINESS_TABLES) {
            const n = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.${table}`)).rows[0]!.n;
            expect(n, table).toBe(0);
          }
        });
      });

      it("refuses writing another company's rows, and changes none of them", async () => {
        const own = OWN[database]();
        const other = OTHER[database]();
        await inTransaction(database, own.orgId, async (db) => {
          // Insert a row labelled with another company.
          expect(
            await stateOf(db, null, "INSERT INTO public.customers (org_id, customer_id, customer_name, customer_email, customer_city) VALUES ($1, 999, 'x', 'x@x.test', 'x')", [other.orgId]),
          ).toBe("42501");
          // Move an own row to another company.
          expect(await stateOf(db, null, "UPDATE public.customers SET org_id = $1 WHERE customer_id = $2", [other.orgId, own.customerId])).toBe("42501");
          // Update or delete another company's rows: they are invisible, so nothing happens.
          const updated = await db.query("UPDATE public.customers SET customer_name = 'hacked' WHERE org_id = $1", [other.orgId]);
          const deleted = await db.query("DELETE FROM public.order_items WHERE org_id = $1", [other.orgId]);
          expect([updated.rowCount, deleted.rowCount]).toEqual([0, 0]);
        });
      });

      it("can't be switched off by the Worker's role", async () => {
        const own = OWN[database]();
        const ownerRole = new URL(database === "shared" ? testDb!.url : testDb!.enterpriseUrl).username;
        await inTransaction(database, own.orgId, async (db) => {
          // Asking Postgres to skip the policies is an error for a role that is subject to them.
          expect(await stateOf(db, "SET LOCAL row_security = off", "SELECT count(*) FROM public.customers")).toBe("42501");
          // Becoming the owner (which has BYPASSRLS) is refused.
          expect(await stateOf(db, null, `SET LOCAL ROLE "${ownerRole}"`)).toBe("42501");
          // Turning the policies off, or making them optional for the owner, is refused.
          expect(await stateOf(db, null, "ALTER TABLE public.customers DISABLE ROW LEVEL SECURITY")).toBe("42501");
          expect(await stateOf(db, null, "ALTER TABLE public.customers NO FORCE ROW LEVEL SECURITY")).toBe("42501");
          expect(await stateOf(db, null, "DROP POLICY IF EXISTS tenant_isolation ON public.customers")).toBe("42501");
          // Emptying a table with TRUNCATE (which skips the policies) is refused.
          expect(await stateOf(db, null, "TRUNCATE public.order_items")).toBe("42501");
          // After all that, still only its own rows.
          const orgIds = (await db.query<{ org_id: string }>("SELECT DISTINCT org_id FROM public.customers")).rows.map((r) => r.org_id);
          expect(orgIds).toEqual([own.orgId]);
        });
      });
    });
  }
});
