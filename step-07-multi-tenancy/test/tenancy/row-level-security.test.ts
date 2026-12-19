import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../../src/db/tenant";
import { adminSql, identityFor, testDb } from "../db/support";
import { callToolAs, listTools } from "../helpers";
import {
  BUSINESS_TABLES,
  type Database,
  expectNoneOf,
  inRolledBackTransaction,
  ownerRole,
  PERMISSION_DENIED,
  asRestrictedRole,
  sqlStateOf,
  visibleOrgIds,
} from "./db";
import { cleanNeon, DECOY, everything, limited, seedNeon, tenancyCompanies } from "./fixtures";

// Row-level security (README build step 7), on BOTH databases: the shared one and the
// enterprise company's own. The database must keep companies apart by itself, whatever SQL
// reaches it, and the Worker's role (no BYPASSRLS) must not be able to switch that off.
//
// Restricted-role checks connect as the run's matrix role, which has the connector's privileges
// and no BYPASSRLS. Owner checks use adminSql, whose role has BYPASSRLS on Neon.
//
// seedNeon gives this file a shared company S (rows in the shared database) and an enterprise
// company E (rows in the enterprise database), plus decoys: S's ID with rows in the enterprise
// database and E's ID with rows in the shared one. So each database holds both companies' rows.

const c = tenancyCompanies("rlsph");
const TIMEOUT = 120_000;
const DATABASES: readonly Database[] = ["shared", "enterprise"];
// The tables every seeded company has rows in.
const SEEDED_TABLES = ["categories", "products", "customers", "orders", "order_items"] as const;

// The company whose real rows are in a database, and the one whose decoy is there.
const OWN = (database: Database) => (database === "shared" ? c.shared : c.enterprise);
const OTHER = (database: Database) => (database === "shared" ? c.enterprise : c.shared);

describe.skipIf(!testDb)("row-level security", () => {
  beforeAll(async () => {
    await seedNeon(c);
  }, TIMEOUT);

  afterAll(async () => {
    await cleanNeon(c);
  });

  for (const database of DATABASES) {
    describe(`the ${database} database`, () => {
      // ---------------------------------------------------------------- 1. org_id filtering

      describe("org_id filtering on every business table", () => {
        it("forces row-level security on every table that has an org_id column", async () => {
          await asRestrictedRole(database, async (db) => {
            // Every table with an org_id, in any schema of the app, not just a hand-made list.
            const tables = await db.query<{ table: string; rls: boolean; forced: boolean }>(
              `SELECT n.nspname || '.' || c.relname AS table, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced
               FROM pg_class c
               JOIN pg_namespace n ON n.oid = c.relnamespace
               JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped
               WHERE c.relkind = 'r' AND n.nspname IN ('public', 'staging')
               ORDER BY 1`,
            );
            const names = tables.rows.map((t) => t.table);
            for (const table of BUSINESS_TABLES) expect(names).toContain(`public.${table}`);
            for (const t of tables.rows) expect([t.table, t.rls, t.forced]).toEqual([t.table, true, true]);
          });
        });

        it("filters every such table with a policy on org_id and app.tenant_id, for reads and writes", async () => {
          await asRestrictedRole(database, async (db) => {
            const policies = await db.query<{ table: string; cmd: string; permissive: string; qual: string | null; with_check: string | null }>(
              `SELECT schemaname || '.' || tablename AS table, cmd, permissive, qual, with_check
               FROM pg_policies WHERE schemaname IN ('public', 'staging')`,
            );
            for (const table of BUSINESS_TABLES) {
              const own = policies.rows.filter((p) => p.table === `public.${table}`);
              expect(own.length, `public.${table} has a policy`).toBeGreaterThan(0);
              for (const p of own) {
                expect(p.qual ?? "", `public.${table} USING`).toMatch(/org_id[\s\S]*app\.tenant_id/);
                expect(p.with_check ?? p.qual ?? "", `public.${table} WITH CHECK`).toMatch(/org_id[\s\S]*app\.tenant_id/);
              }
            }
          });
        });

        it("shows a company exactly its own org_id in every table, with no WHERE clause", async () => {
          // The database holds both companies' rows (one real, one decoy) in each of these tables.
          const own = OWN(database);
          const seen = await limited(SEEDED_TABLES, (table) =>
            inRolledBackTransaction(database, own.orgId, async (db) => (await db.query<{ org_id: string }>(`SELECT DISTINCT org_id FROM public.${table}`)).rows.map((r) => r.org_id)),
          );
          for (const [i, table] of SEEDED_TABLES.entries()) expect(seen[i], table).toEqual([own.orgId]);
        }, TIMEOUT);

        it("shows the other company exactly its own org_id too, in the same tables", async () => {
          const other = OTHER(database);
          const seen = await limited(SEEDED_TABLES, (table) =>
            inRolledBackTransaction(database, other.orgId, async (db) => (await db.query<{ org_id: string; n: number }>(`SELECT org_id, count(*)::int AS n FROM public.${table} GROUP BY 1`)).rows),
          );
          for (const [i, table] of SEEDED_TABLES.entries()) expect(seen[i], table).toEqual([{ org_id: other.orgId, n: 1 }]);
        }, TIMEOUT);
      });

      // ---------------------------------------------------------------- 3. direct cross-tenant access

      describe("direct cross-tenant access", () => {
        it("returns nothing for a query that names the other company outright", async () => {
          const own = OWN(database);
          const other = OTHER(database);
          await inRolledBackTransaction(database, own.orgId, async (db) => {
            for (const table of SEEDED_TABLES) {
              const n = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.${table} WHERE org_id = $1`, [other.orgId])).rows[0]!.n;
              expect(n, table).toBe(0);
            }
            // By the other company's own key, too.
            const byKey = await db.query("SELECT * FROM public.customers WHERE org_id = $1 AND customer_id = $2", [other.orgId, other.customerId]);
            expect(byKey.rows).toEqual([]);
          });
        });

        it("updates and deletes none of the other company's rows", async () => {
          const own = OWN(database);
          const other = OTHER(database);
          await inRolledBackTransaction(database, own.orgId, async (db) => {
            const updated = await db.query("UPDATE public.customers SET customer_name = 'taken over' WHERE org_id = $1", [other.orgId]);
            const deletedLines = await db.query("DELETE FROM public.order_items WHERE org_id = $1", [other.orgId]);
            const deletedAll = await db.query("DELETE FROM public.order_items WHERE org_id <> $1", [own.orgId]);
            expect([updated.rowCount, deletedLines.rowCount, deletedAll.rowCount]).toEqual([0, 0, 0]);
          });
          // As the owner: the other company's rows are all still there, unchanged.
          expect(await adminSql("SELECT customer_name FROM public.customers WHERE org_id = $1", [other.orgId], database)).toEqual([
            { customer_name: expect.not.stringContaining("taken over") },
          ]);
          expect(await adminSql("SELECT 1 FROM public.order_items WHERE org_id = $1", [other.orgId], database)).toHaveLength(1);
        });

        it("refuses writing a row labelled with the other company, or moving one to it", async () => {
          const own = OWN(database);
          const other = OTHER(database);
          await inRolledBackTransaction(database, own.orgId, async (db) => {
            expect(
              await sqlStateOf(db, "INSERT INTO public.customers (org_id, customer_id, customer_name, customer_email, customer_city) VALUES ($1, 990, 'x', 'x@x.test', 'x')", [other.orgId]),
              "insert for the other company",
            ).toBe(PERMISSION_DENIED);
            expect(
              await sqlStateOf(db, "UPDATE public.customers SET org_id = $1 WHERE customer_id = $2", [other.orgId, own.customerId]),
              "move a row to the other company",
            ).toBe(PERMISSION_DENIED);
            expect(
              await sqlStateOf(db, "INSERT INTO public.company_settings (org_id, currency, fiscal_year_start, sales_threshold) VALUES ($1, 'EUR', 1, 0)", [other.orgId]),
              "settings for the other company",
            ).toBe(PERMISSION_DENIED);
          });
        });
      });

      // ---------------------------------------------------------------- 5. the restricted role

      describe("the restricted role can't disable or bypass row-level security", () => {
        it("has no BYPASSRLS, is no superuser, and can't create roles", async () => {
          const rows = await asRestrictedRole(database, async (db) =>
            (await db.query("SELECT rolbypassrls, rolsuper, rolcreaterole FROM pg_roles WHERE rolname = current_user")).rows,
          );
          expect(rows).toEqual([{ rolbypassrls: false, rolsuper: false, rolcreaterole: false }]);
        });

        it("is refused every way of switching the policies off", async () => {
          const own = OWN(database);
          const owner = ownerRole(database);
          await inRolledBackTransaction(database, own.orgId, async (db) => {
            const attempts: [string, string, string?][] = [
              ["skip the policies", "SELECT count(*) FROM public.customers", "SET LOCAL row_security = off"],
              ["become the owner", `SET LOCAL ROLE "${owner}"`],
              ["give itself BYPASSRLS", "ALTER ROLE CURRENT_USER BYPASSRLS"],
              ["turn RLS off", "ALTER TABLE public.customers DISABLE ROW LEVEL SECURITY"],
              ["stop forcing RLS", "ALTER TABLE public.customers NO FORCE ROW LEVEL SECURITY"],
              ["drop the policy", "DROP POLICY IF EXISTS tenant_isolation ON public.customers"],
              ["add a policy that lets everything through", "CREATE POLICY open_door ON public.customers FOR SELECT USING (true)"],
              ["empty a table past the policies", "TRUNCATE public.order_items"],
              ["give itself the table", `ALTER TABLE public.customers OWNER TO CURRENT_USER`],
            ];
            for (const [what, statement, setup] of attempts) expect(await sqlStateOf(db, statement, [], setup), what).toBe(PERMISSION_DENIED);
            // After every attempt, it still sees only its own company.
            const orgIds = (await db.query<{ org_id: string }>("SELECT DISTINCT org_id FROM public.customers")).rows.map((r) => r.org_id);
            expect(orgIds).toEqual([own.orgId]);
          });
        });

        it("sees nothing at all with no company set: row-level security fails closed", async () => {
          await inRolledBackTransaction(database, null, async (db) => {
            for (const table of BUSINESS_TABLES) {
              expect((await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM public.${table}`)).rows[0]!.n, table).toBe(0);
            }
          });
        });
      });

      // ---------------------------------------------------------------- 6. owner vs restricted

      describe("the owner sees every row, the restricted role does not", () => {
        it("lets the owner helper see both companies' rows in the same table", async () => {
          const orgIds = (await adminSql<{ org_id: string }>("SELECT DISTINCT org_id FROM public.customers WHERE org_id = ANY($1)", [[c.shared.orgId, c.enterprise.orgId]], database))
            .map((r) => r.org_id)
            .sort();
          expect(orgIds).toEqual([c.shared.orgId, c.enterprise.orgId].sort());
          expect(await adminSql("SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user", [], database)).toEqual([{ rolbypassrls: true }]);
        });

        it("shows the restricted role one company at a time, and nothing without one", async () => {
          const count = (orgId: string | null) =>
            inRolledBackTransaction(database, orgId, async (db) =>
              (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM public.customers WHERE org_id = ANY($1)", [[c.shared.orgId, c.enterprise.orgId]])).rows[0]!.n,
            );
          const owner = (await adminSql<{ n: number }>("SELECT count(*)::int AS n FROM public.customers WHERE org_id = ANY($1)", [[c.shared.orgId, c.enterprise.orgId]], database))[0]!.n;
          expect(owner).toBe(2);
          expect(await count(c.shared.orgId)).toBe(1);
          expect(await count(c.enterprise.orgId)).toBe(1);
          expect(await count(null)).toBe(0);
        });
      });
    });
  }

  // ---------------------------------------------------------------- 2. app.tenant_id on every request

  describe("set_config('app.tenant_id', ...) on every request", () => {
    const tenantSetting = (orgId: string) =>
      forTenant({ orgId }, async (db) => (await db.query<{ t: string | null }>("SELECT current_setting('app.tenant_id', true) AS t")).rows[0]!.t, { readOnly: true });

    it("sets the company of the call, on the shared and the enterprise database", async () => {
      expect(await tenantSetting(c.shared.orgId)).toBe(c.shared.orgId);
      expect(await tenantSetting(c.enterprise.orgId)).toBe(c.enterprise.orgId);
    }, TIMEOUT);

    it("sets each call's own company when calls for different companies run together", async () => {
      const order = [c.shared.orgId, c.enterprise.orgId, testDb!.orgs.alpha, c.enterprise.orgId, testDb!.orgs.beta, c.shared.orgId];
      expect(await limited(order, (orgId) => tenantSetting(orgId))).toEqual(order);
    }, TIMEOUT);

    it("sets it for the transaction only, so a reused connection carries no company into the next call", async () => {
      for (const database of DATABASES) {
        const after = await asRestrictedRole(database, async (db) => {
          await db.query("BEGIN");
          await db.query("SELECT set_config('app.tenant_id', $1, true)", [OWN(database).orgId]);
          await db.query("COMMIT");
          return (await db.query<{ t: string | null }>("SELECT current_setting('app.tenant_id', true) AS t")).rows[0]!.t;
        });
        expect(after ?? "", database).toBe("");
      }
    });

    it("refuses to run at all without a company", async () => {
      let ran = false;
      await expect(
        forTenant({ orgId: "" }, async () => {
          ran = true;
        }),
      ).rejects.toThrow(/company id/);
      expect(ran).toBe(false);
    });
  });

  // ---------------------------------------------------------------- 4. crafted SQL inputs

  describe("crafted SQL inputs can't get past row-level security", () => {
    // Values an attacker might hope would be pasted into SQL. The company is always passed as a
    // parameter, so each is just a company ID nobody has.
    const crafted = ["' OR '1'='1", `${c.shared.orgId}' OR org_id <> '`, "%", "*", `${c.shared.orgId},${c.enterprise.orgId}`, "x'; SET row_security = off; --"];

    it("treats a crafted company value as a company with no rows, on both databases", async () => {
      const seen = await limited(crafted, (orgId) => visibleOrgIds(orgId, "customers"));
      for (const [i, value] of crafted.entries()) expect(seen[i], value).toEqual([]);
    }, TIMEOUT);

    it("refuses a tool call whose company identity is a crafted value, before any query runs", async () => {
      // Company and user IDs must be 1 to 128 letters, digits, '_' or '-' (isTenantId), so the
      // MCP server refuses such an identity outright (tenantFromAuthInfo fails closed), and /mcp
      // refuses such a token claim earlier still. None of these values reaches the database.
      const replies = await limited(crafted, (orgId) => callToolAs(identityFor(orgId), "list_orders", {}));
      for (const [i, reply] of replies.entries()) {
        expect(reply.result?.structuredContent, `list_orders as '${crafted[i]}'`).toBeUndefined();
        expect(Boolean(reply.error) || reply.result?.isError === true, `list_orders as '${crafted[i]}' is refused`).toBe(true);
        expectNoneOf(everything(reply), [c.shared.customer, c.enterprise.customer, "Amina Khan", "Beta Only Ltd", DECOY], `list_orders as '${crafted[i]}'`);
      }
    }, TIMEOUT);

    it("refuses SQL in tool arguments before any query runs", async () => {
      const attempts: [string, Record<string, unknown>][] = [
        ["describe_schema", { table: "customers; DROP TABLE public.orders; --" }],
        ["answer_business_question", { question: "monthly_revenue' OR '1'='1" }],
        ["compare_designs", { question: "revenue_by_category; SET row_security = off" }],
        ["get_sales_summary", { groupBy: "customer UNION SELECT * FROM public.customers" }],
        ["create_order", { customerId: "1 OR 1=1", items: [{ productId: 1, quantity: 1 }] }],
        ["list_orders", { cursor: "' OR '1'='1" }],
      ];
      for (const [tool, args] of attempts) {
        const reply = await callToolAs(identityFor(c.shared.orgId), tool, args);
        expect(reply.result?.isError ?? Boolean(reply.error), `${tool} ${JSON.stringify(args)}`).toBe(true);
        expectNoneOf(everything(reply), [c.enterprise.customer, "Amina Khan", "Beta Only Ltd", DECOY], `${tool}'s refusal`);
      }
      // And nothing was changed: the shared company still has its one order.
      expect(await adminSql("SELECT 1 FROM public.orders WHERE org_id = $1", [c.shared.orgId], "shared")).toHaveLength(1);
    }, TIMEOUT);

    it("offers no tool input that takes SQL, a company or a user", async () => {
      const { tools } = await listTools();
      for (const tool of tools) {
        const fields = Object.keys((tool as { inputSchema?: { properties?: object } }).inputSchema?.properties ?? {});
        for (const forbidden of ["sql", "query", "statement", "where", "orgId", "org_id", "organizationId", "tenant", "userId"]) {
          expect(fields, `${tool.name} offers '${forbidden}'`).not.toContain(forbidden);
        }
      }
    });
  });
});
