import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withDb } from "../../src/db/client";
import { forTenant } from "../../src/db/tenant";
import { callToolAs } from "../helpers";
import { adminSql, identityFor, pointAtTestDatabaseAsRestrictedRole, sqlState, testDb } from "./support";

// Row-level security, proved in three layers (the Step 06 README, build step 6, lessons 19.8, 19.9, 19.10, 19.12):
//   1. the policies and the gaps they do not cover, read from Postgres's own catalog,
//   2. a data matrix: act as one company against every table and every tool, and find
//      nothing of another company's,
//   3. planted bugs the matrix must catch, removed again afterwards.
//
// Everything here runs as a role WITHOUT BYPASSRLS (test/global-setup.ts makes it, a member of
// connector). The database owner has BYPASSRLS on Neon, so as the owner these tests would pass
// whatever the policies said.

const BETA_ONLY = "Beta Only Ltd"; // beta's first customer, renamed by the test setup
const BETA_SECRET = "Beta Secret Customer"; // a customer and a product that exist for another company only (a fixture below)
const FIXTURE_ORG = "org-rls-fixture";

describe.skipIf(!testDb)("row-level security", () => {
  let orgs: NonNullable<typeof testDb>["orgs"];

  beforeAll(async () => {
    orgs = pointAtTestDatabaseAsRestrictedRole().orgs;
    // A customer id and a product id (7700) that exist for another company only, so a leak of
    // "another company's id" is visible. A company of its own, so no other test sees these rows.
    await asCompanyOwner(FIXTURE_ORG, async (db) => {
      await db.query("INSERT INTO public.categories (org_id, category_id, category_name) VALUES ($1, 1, 'Fixture')", [FIXTURE_ORG]);
      await db.query(
        `INSERT INTO public.customers (org_id, customer_id, customer_name, customer_email, customer_city)
         VALUES ($1, 7700, $2, 'secret@fixture.example', 'Quetta')`,
        [FIXTURE_ORG, BETA_SECRET],
      );
      await db.query(
        `INSERT INTO public.products (org_id, product_id, product_name, category_id, catalog_price)
         VALUES ($1, 7700, $2, 1, 1.00)`,
        [FIXTURE_ORG, BETA_SECRET],
      );
    });
  });

  afterAll(async () => {
    if (!testDb) return;
    await asCompanyOwner(FIXTURE_ORG, async (db) => {
      for (const table of ["products", "customers", "categories"]) await db.query(`DELETE FROM public.${table} WHERE org_id = $1`, [FIXTURE_ORG]);
    });
  });

  // A short transaction as the owner for one company, over a direct connection.
  async function asCompanyOwner(org: string, run: (db: pg.Client) => Promise<void>): Promise<void> {
    const client = new pg.Client({ connectionString: testDb!.url });
    client.on("error", () => {});
    await client.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
      await run(client);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      await client.end().catch(() => {});
    }
  }

  // ------------------------------------------------------------------ 1. policies and gaps

  describe("the policies", () => {
    const orgTables = async () =>
      (
        await adminSql<{ t: string }>(
          `SELECT c.table_schema || '.' || c.table_name AS t
           FROM information_schema.columns c
           JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
           WHERE c.column_name = 'org_id' AND t.table_type = 'BASE TABLE' AND c.table_schema IN ('public', 'staging')
           ORDER BY 1`,
        )
      ).map((r) => r.t);

    it("finds all thirteen tables with an org_id column (the eleven business tables, tenants and company_settings)", async () => {
      expect(await orgTables()).toEqual([
        "public.categories",
        "public.company_settings",
        "public.customers",
        "public.order_items",
        "public.orders",
        "public.products",
        "public.tenants",
        "staging.customers_2nf",
        "staging.flat_sales",
        "staging.order_items_2nf",
        "staging.orders_2nf",
        "staging.products_2nf",
        "staging.sales_1nf",
      ]);
    });

    it("has row-level security enabled AND forced on every table with an org_id column", async () => {
      for (const table of await orgTables()) {
        const [flags] = await adminSql<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
          "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = $1::regclass",
          [table],
        );
        expect(flags, table).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
      }
    });

    it("has exactly one policy per table: for all commands and all roles, with USING and WITH CHECK on the company", async () => {
      for (const table of await orgTables()) {
        const [schema, name] = table.split(".");
        const policies = await adminSql<{ policyname: string; cmd: string; roles: string; qual: string; with_check: string }>(
          "SELECT policyname, cmd, roles::text, qual, with_check FROM pg_policies WHERE schemaname = $1 AND tablename = $2",
          [schema, name],
        );
        expect(policies, table).toHaveLength(1);
        const [policy] = policies;
        expect(policy!.policyname, table).toBe("tenant_isolation");
        expect(policy!.cmd, table).toBe("ALL");
        expect(policy!.roles, table).toBe("{public}");
        const company = /^\(org_id = current_setting\('app\.tenant_id'::text, true\)\)$/;
        expect(policy!.qual, `${table} USING`).toMatch(company);
        expect(policy!.with_check, `${table} WITH CHECK`).toMatch(company);
      }
    });
  });

  describe("the seed script", () => {
    it("works for a role that row-level security applies to, because it sets the company itself", async () => {
      const run = testDb!.seedUnderRls;
      expect(run.exitCode, run.output).toBe(0);
      expect(run.output).toContain(`Seeded company '${testDb!.seededUnderRlsOrg}'`);
      const [counts] = await adminSql<Record<string, number>>(
        `SELECT (SELECT count(*)::int FROM public.customers WHERE org_id = $1) AS customers,
                (SELECT count(*)::int FROM public.orders WHERE org_id = $1) AS orders,
                (SELECT count(*)::int FROM public.order_items WHERE org_id = $1) AS order_items,
                (SELECT count(*)::int FROM staging.flat_sales WHERE org_id = $1) AS flat`,
        [testDb!.seededUnderRlsOrg],
      );
      expect(counts).toEqual({ customers: 3, orders: 8, order_items: 13, flat: 12 });
    });
  });

  describe("the gaps row-level security does not cover (lesson 19.10)", () => {
    it("lets neither the owner nor the connector TRUNCATE a business table", async () => {
      const tables = (await adminSql<{ t: string }>("SELECT schemaname || '.' || tablename AS t FROM pg_policies")).map((r) => r.t);
      expect(tables.length).toBe(13);
      for (const table of tables) {
        const [grants] = await adminSql<{ owner: boolean; connector: boolean }>(
          "SELECT has_table_privilege(current_user, $1::text, 'TRUNCATE') AS owner, has_table_privilege('connector', $1::text, 'TRUNCATE') AS connector",
          [table],
        );
        expect(grants, table).toEqual({ owner: false, connector: false });
      }
    });

    it("has no SECURITY DEFINER function in the business schemas", async () => {
      const definers = await adminSql(
        `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname IN ('public', 'staging') AND p.prosecdef`,
      );
      expect(definers).toEqual([]);
    });

    it("has no materialized view, and any view is security_invoker", async () => {
      const objects = await adminSql<{ relname: string; relkind: string; reloptions: string[] | null }>(
        `SELECT c.relname, c.relkind, c.reloptions FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname IN ('public', 'staging') AND c.relkind IN ('v', 'm')`,
      );
      for (const o of objects) {
        expect(o.relkind, `${o.relname} is a materialized view`).toBe("v");
        expect(o.reloptions ?? [], `${o.relname} is not security_invoker`).toContain("security_invoker=true");
      }
    });

    it("lets the connector read no table that has no row-level security", async () => {
      const open = await adminSql<{ t: string }>(
        `SELECT n.nspname || '.' || c.relname AS t
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind IN ('r', 'p', 'v', 'm') AND n.nspname IN ('public', 'staging')
           AND NOT c.relrowsecurity
           AND (has_table_privilege('connector', c.oid, 'SELECT') OR has_table_privilege('connector', c.oid, 'INSERT'))`,
      );
      expect(open).toEqual([]);
    });

    it("refuses the restricted role a table it was not granted", async () => {
      await withoutTenant("none", async (db) => {
        expect(await sqlState(db, "SELECT 1 FROM public.schema_migrations")).toBe("42501");
        expect(await sqlState(db, "SELECT 1 FROM staging.sales_1nf")).toBe("42501");
      });
    });
  });

  // ------------------------------------------------------------------ 2. the data matrix

  // How a query reaches the database. The real way is forTenant. The other is a bug.
  type Access = <T>(org: string, run: (db: pg.Client) => Promise<T>) => Promise<T>;
  const viaForTenant: Access = (org, run) => forTenant({ orgId: org }, run);
  // A query outside forTenant: a connection with no company set.
  const withoutTenant: Access = (_org, run) =>
    withDb(async (db) => {
      await db.query("BEGIN");
      try {
        return await run(db);
      } finally {
        await db.query("ROLLBACK").catch(() => {});
      }
    });

  class Rollback<T> extends Error {
    constructor(readonly value: T) {
      super("rollback");
    }
  }
  // Run `run`, return what it returned, and always roll the transaction back, so a write that
  // should have been refused but was not leaves nothing behind.
  async function rolledBack<T>(access: Access, org: string, run: (db: pg.Client) => Promise<T>): Promise<T> {
    try {
      await access(org, async (db) => {
        throw new Rollback(await run(db));
      });
    } catch (err) {
      if (err instanceof Rollback) return err.value as T;
      throw err;
    }
    throw new Error("unreachable");
  }

  // Every table the restricted role may read. (The other staging tables are refused above.)
  const READABLE = ["public.customers", "public.categories", "public.products", "public.orders", "public.order_items", "staging.flat_sales"];

  // Reading: company alpha sees alpha's rows and only alpha's; the company with no data sees nothing.
  async function readViolations(access: Access): Promise<string[]> {
    const violations: string[] = [];
    // One connection per company, every table on it (a connection to Neon takes a moment).
    const alphaSees = await access(orgs.alpha, async (db) => {
      const seen: Record<string, string[]> = {};
      for (const table of READABLE) seen[table] = (await db.query<{ org_id: string }>(`SELECT DISTINCT org_id FROM ${table}`)).rows.map((r) => r.org_id);
      return seen;
    });
    const emptySees = await access(orgs.empty, async (db) => {
      const seen: Record<string, number> = {};
      for (const table of READABLE) seen[table] = (await db.query(`SELECT 1 FROM ${table} LIMIT 1`)).rowCount ?? 0;
      return seen;
    });
    for (const table of READABLE) {
      const alpha = alphaSees[table]!;
      if (alpha.length === 0) violations.push(`${table}: alpha cannot see its own rows`);
      else if (alpha.some((o) => o !== orgs.alpha)) violations.push(`${table}: alpha sees rows of ${alpha.filter((o) => o !== orgs.alpha).join(", ")}`);
      if (emptySees[table] !== 0) violations.push(`${table}: a company with no data sees rows`);
    }
    return violations;
  }

  // One INSERT for company beta per final table, run while acting as alpha.
  const CROSS_TENANT_INSERTS: [string, string][] = [
    ["public.customers", "INSERT INTO public.customers (org_id, customer_id, customer_name, customer_email, customer_city) VALUES ($1, 9001, 'x', 'x@x.example', 'x')"],
    ["public.categories", "INSERT INTO public.categories (org_id, category_id, category_name) VALUES ($1, 9001, 'x')"],
    ["public.products", "INSERT INTO public.products (org_id, product_id, product_name, category_id, catalog_price) VALUES ($1, 9001, 'x', 1, 1)"],
    ["public.orders", "INSERT INTO public.orders (org_id, order_id, customer_id, order_date) VALUES ($1, 'X9001', 1, now())"],
    ["public.order_items", "INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, '1001', 99, 1, 1, 1)"],
  ];

  // Writing: acting as alpha, no statement may change, remove or create a row of beta's, nor
  // move one of alpha's rows to beta. Each is attempted inside a transaction that is rolled back.
  async function writeViolations(access: Access): Promise<string[]> {
    return rolledBack(access, orgs.alpha, (db) => writeViolationsOn(db));
  }
  // The same checks on a connection that is already inside a transaction acting as alpha.
  async function writeViolationsOn(db: pg.Client): Promise<string[]> {
    {
      const violations: string[] = [];
      for (const table of READABLE.filter((t) => t.startsWith("public."))) {
        const update = await db.query(`UPDATE ${table} SET org_id = org_id WHERE org_id = $1`, [orgs.beta]);
        if (update.rowCount) violations.push(`${table}: alpha updated ${update.rowCount} rows of beta`);
        const del = await db.query(`DELETE FROM ${table} WHERE org_id = $1`, [orgs.beta]);
        if (del.rowCount) violations.push(`${table}: alpha deleted ${del.rowCount} rows of beta`);
      }
      for (const [table, insert] of CROSS_TENANT_INSERTS) {
        const code = await sqlState(db, insert, [orgs.beta]);
        if (code !== "42501") violations.push(`${table}: inserting a row for beta while acting as alpha gave ${code ?? "success"}, not a policy refusal`);
      }
      const moved = await sqlState(db, "UPDATE public.customers SET org_id = $2 WHERE org_id = $1 AND customer_id = 1", [orgs.alpha, orgs.beta]);
      if (moved !== "42501") violations.push(`public.customers: moving an alpha row to beta gave ${moved ?? "success"}, not a policy refusal`);
      return violations;
    }
  }

  describe("the data matrix: every table", () => {
    it("shows each company only its own rows in every table it may read", async () => {
      expect(await readViolations(viaForTenant)).toEqual([]);
    }, 120_000);

    it("lets a company write only its own rows in every table", async () => {
      expect(await writeViolations(viaForTenant)).toEqual([]);
    }, 120_000);

    it("fails closed: with no company set, a query sees nothing and can write nothing", async () => {
      await withoutTenant("none", async (db) => {
        for (const table of READABLE) expect((await db.query(`SELECT 1 FROM ${table} LIMIT 1`)).rowCount, table).toBe(0);
      });
      await withoutTenant("none", async (db) => {
        for (const [table, insert] of CROSS_TENANT_INSERTS) {
          expect(await sqlState(db, insert, [orgs.alpha]), table).toBe("42501");
        }
      });
    });

    it("does not carry a company from one call to the next on the same connection", async () => {
      // Two calls in a row for different companies: each sees only its own rows, whichever connection it gets.
      for (let i = 0; i < 4; i++) {
        const org = i % 2 === 0 ? orgs.alpha : orgs.beta;
        const seen = await viaForTenant(org, async (db) => (await db.query<{ org_id: string }>("SELECT DISTINCT org_id FROM public.orders")).rows.map((r) => r.org_id));
        expect(seen, `call ${i}`).toEqual([org]);
      }
      // And a connection used after a transaction ends has no company at all.
      const after = await withoutTenant("none", async (db) => (await db.query("SELECT current_setting('app.tenant_id', true) AS t")).rows[0]!.t);
      expect(after === null || after === "").toBe(true);
    });
  });

  describe("the data matrix: every tool", () => {
    const call = async (org: string, tool: string, args: Record<string, unknown>) => {
      const reply = await callToolAs(identityFor(org), tool, args);
      return reply;
    };
    const QUESTIONS = ["monthly_revenue", "top_products", "best_customers", "revenue_by_category", "revenue_by_city", "average_order_value", "orders_per_customer", "price_changes", "slowest_products", "recent_orders"];
    const COMPARISONS = ["revenue_by_category", "revenue_by_customer", "revenue_by_product", "customers_by_city"];
    const calls: [string, string, Record<string, unknown>][] = [
      ["describe_schema", "all tables", {}],
      ...QUESTIONS.map((q): [string, string, Record<string, unknown>] => ["answer_business_question", q, { question: q, limit: 20 }]),
      ...COMPARISONS.map((q): [string, string, Record<string, unknown>] => ["compare_designs", q, { question: q }]),
      ["list_orders", "first page", { pageSize: 25 }],
      ["get_sales_summary", "month", { groupBy: "month" }],
      ["get_sales_summary", "product", { groupBy: "product", limit: 20 }],
      ["get_sales_summary", "customer", { groupBy: "customer", limit: 20 }],
    ];

    it.each(calls)("%s (%s) as alpha shows nothing of beta's and something of alpha's", async (tool, _label, args) => {
      const reply = await call(orgs.alpha, tool, args);
      expect(reply.result?.isError, JSON.stringify(reply)).toBeUndefined();
      const text = JSON.stringify(reply.result);
      expect(text).not.toContain(BETA_ONLY);
      expect(text).not.toContain(BETA_SECRET);
      // The positive control: alpha's own data is there, so "nothing leaked" is not "nothing came back".
      const data = reply.result!.structuredContent as Record<string, unknown>;
      if ("rows" in data) expect((data.rows as unknown[]).length, "rows").toBeGreaterThan(0);
      else if ("orders" in data) expect((data.orders as unknown[]).length, "orders").toBeGreaterThan(0);
      else if ("tables" in data) expect((data.tables as { rowsInYourCompany: number }[]).some((t) => t.rowsInYourCompany > 0)).toBe(true);
      else if ("flat" in data) expect((data.flat as unknown[]).length + (data.normalized as unknown[]).length).toBeGreaterThan(0);
      else throw new Error(`${tool} returned a shape this test does not know`);
    });

    it.each(calls)("%s (%s) as the company with no data shows no rows", async (tool, _label, args) => {
      const reply = await call(orgs.empty, tool, args);
      if (reply.result?.isError) {
        // compare_designs reports "no data" as an error with the hint to load the seed data.
        expect(reply.result.content[0]!.text).toContain("No rows for your company");
        return;
      }
      const data = reply.result!.structuredContent as Record<string, unknown>;
      const text = JSON.stringify(data);
      expect(text).not.toContain(BETA_ONLY);
      expect(text).not.toMatch(/Amina Khan|Gel Pen|Karachi|Lahore/);
      // A question that aggregates without grouping (average_order_value) still returns one row,
      // of zeros and nulls: what matters is that it holds no company's numbers.
      if ("rows" in data) {
        for (const row of data.rows as Record<string, unknown>[]) {
          for (const v of Object.values(row)) expect(v === null || v === 0, JSON.stringify(row)).toBe(true);
        }
      }
      if ("orders" in data) expect(data.orders).toEqual([]);
      if ("tables" in data) for (const t of data.tables as { rowsInYourCompany: number }[]) expect(t.rowsInYourCompany).toBe(0);
    });

    it("shows beta its own customer, which proves the beta marker would show up if it leaked", async () => {
      const reply = await call(orgs.beta, "answer_business_question", { question: "best_customers", limit: 20 });
      expect(JSON.stringify(reply.result)).toContain(BETA_ONLY);
    });

    it("gives the same 'not found' for a customer of another company as for one that does not exist", async () => {
      const text = async (customerId: number) => {
        const reply = await call(orgs.alpha, "create_order", { customerId, items: [{ productId: 1, quantity: 1 }] });
        expect(reply.result?.isError).toBe(true);
        return reply.result!.content[0]!.text.replaceAll(String(customerId), "<id>");
      };
      const otherCompanys = await text(7700); // exists, for another company only
      const nobodys = await text(7701); // exists for nobody
      expect(otherCompanys).toBe(nobodys);
      expect(otherCompanys).not.toContain(BETA_SECRET);
    });

    it("gives the same 'not found' for a product of another company as for one that does not exist", async () => {
      const text = async (productId: number) => {
        const reply = await call(orgs.alpha, "create_order", { customerId: 1, items: [{ productId, quantity: 1 }] });
        expect(reply.result?.isError).toBe(true);
        return reply.result!.content[0]!.text.replaceAll(String(productId), "<id>");
      };
      const otherCompanys = await text(7700);
      const nobodys = await text(7701);
      expect(otherCompanys).toBe(nobodys);
      expect(otherCompanys).not.toContain(BETA_SECRET);
    });
  });

  // ------------------------------------------------------------------ 3. planted bugs

  describe("planted bugs the matrix must catch", () => {
    it("catches a policy whose WITH CHECK is true (then it is removed)", async () => {
      // Before: the matrix is clean.
      expect(await writeViolations(viaForTenant)).toEqual([]);
      // Plant the bug on one table: USING is right, but WITH CHECK (true) lets a company write rows
      // for anyone. The swap is one short statement (Postgres runs both parts as one transaction,
      // so there is no moment with no policy). It must not stay open while the matrix runs: DROP
      // POLICY locks the whole table, and the other test files, which share this database, would
      // queue behind that lock until they timed out. Only writes are weaker while it is planted,
      // and only this file checks a cross-company write to customers.
      await adminSql(
        "DROP POLICY tenant_isolation ON public.customers; " +
          "CREATE POLICY tenant_isolation ON public.customers USING (org_id = current_setting('app.tenant_id', true)) WITH CHECK (true)",
      );
      try {
        // The matrix runs as the restricted role through forTenant, as the Worker does, and rolls back every write.
        const caught = await writeViolations(viaForTenant);
        expect(caught.length, "the matrix did not notice the planted WITH CHECK (true)").toBeGreaterThan(0);
        expect(caught.join("\n")).toContain("public.customers");
        // Only that table is affected: every other table still refuses every cross-company write.
        expect(caught.every((v) => v.startsWith("public.customers"))).toBe(true);
      } finally {
        // Remove the bug: put the real policy back, also in one statement.
        await adminSql(
          "DROP POLICY IF EXISTS tenant_isolation ON public.customers; " +
            "CREATE POLICY tenant_isolation ON public.customers USING (org_id = current_setting('app.tenant_id', true)) WITH CHECK (org_id = current_setting('app.tenant_id', true))",
        );
      }
      // After: the real policy is back and the matrix is clean again.
      const [policy] = await adminSql<{ with_check: string }>(
        "SELECT with_check FROM pg_policies WHERE schemaname = 'public' AND tablename = 'customers'",
      );
      expect(policy!.with_check).toMatch(/current_setting\('app\.tenant_id'::text, true\)/);
      expect(await writeViolations(viaForTenant)).toEqual([]);
    }, 180_000);

    it("catches a query outside forTenant (then it is removed)", async () => {
      // The bug: reading through a connection that never set a company. Under row-level security
      // it sees nothing, so the matrix's own-data check fails.
      const caught = await readViolations(withoutTenant);
      expect(caught.length, "the matrix did not notice a query outside forTenant").toBeGreaterThan(0);
      expect(caught.join("\n")).toContain("alpha cannot see its own rows");
      // Removed: through forTenant it is clean.
      expect(await readViolations(viaForTenant)).toEqual([]);
    }, 180_000);
  });
});
