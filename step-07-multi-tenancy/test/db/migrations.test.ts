import { beforeAll, describe, expect, it } from "vitest";
import { pointAtTestDatabase, sql, testDb } from "./support";

// The migrations ran on a brand new, empty database, with the real runner, before this
// file started (test/global-setup.ts). These tests check what that left behind.
describe.skipIf(!testDb)("migrations on a fresh database", () => {
  beforeAll(() => {
    pointAtTestDatabase();
  });

  it("applied all nine files, in order, on the first run", () => {
    const run = testDb!.migrateFirst;
    expect(run.exitCode, run.output).toBe(0);
    const order = [
      "Applied 0001_staging_flat_sales.sql",
      "Applied 0002_first_normal_form.sql",
      "Applied 0003_second_normal_form.sql",
      "Applied 0004_third_normal_form.sql",
      "Applied 0005_connector_role.sql",
      "Applied 0006_connector_grants.sql",
      "Applied 0007_row_level_security.sql",
      "Applied 0008_tenants.sql",
      "Applied 0009_company_settings.sql",
    ].map((line) => run.output.indexOf(line));
    expect(order.every((i) => i >= 0), run.output).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(run.output).toContain("Done: 9 migration(s) applied.");
  });

  it("does nothing on a second run", () => {
    const run = testDb!.migrateSecond;
    expect(run.exitCode, run.output).toBe(0);
    expect(run.output).toContain("9 already applied");
    expect(run.output).toContain("Nothing to run.");
    expect(run.output).not.toContain("Applied 000");
  });

  it("recorded each file once, with a checksum", async () => {
    const rows = await sql<{ filename: string; checksum: string }>("SELECT filename, checksum FROM schema_migrations ORDER BY filename");
    expect(rows.map((r) => r.filename)).toEqual([
      "0001_staging_flat_sales.sql",
      "0002_first_normal_form.sql",
      "0003_second_normal_form.sql",
      "0004_third_normal_form.sql",
      "0005_connector_role.sql",
      "0006_connector_grants.sql",
      "0007_row_level_security.sql",
      "0008_tenants.sql",
      "0009_company_settings.sql",
    ]);
    for (const row of rows) expect(row.checksum).toMatch(/^[0-9a-f]{64}$/);
  });

  it("created the final five tables and kept the staging tables", async () => {
    const rows = await sql<{ table_schema: string; table_name: string }>(
      `SELECT table_schema, table_name FROM information_schema.tables
       WHERE table_schema IN ('public', 'staging') ORDER BY 1, 2`,
    );
    const names = rows.map((r) => `${r.table_schema}.${r.table_name}`);
    for (const t of ["customers", "categories", "products", "orders", "order_items", "schema_migrations"]) {
      expect(names).toContain(`public.${t}`);
    }
    for (const t of ["flat_sales", "sales_1nf", "customers_2nf", "products_2nf", "orders_2nf", "order_items_2nf"]) {
      expect(names).toContain(`staging.${t}`);
    }
  });

  it("loaded the demo company: 12 flat rows become 13 lines, 3 customers, 3 categories, 4 products, 8 orders", async () => {
    const [counts] = await sql<Record<string, number>>(
      `SELECT (SELECT count(*)::int FROM staging.flat_sales WHERE org_id = 'demo-org') AS flat,
              (SELECT count(*)::int FROM staging.sales_1nf WHERE org_id = 'demo-org') AS lines_1nf,
              (SELECT count(*)::int FROM public.customers WHERE org_id = 'demo-org') AS customers,
              (SELECT count(*)::int FROM public.categories WHERE org_id = 'demo-org') AS categories,
              (SELECT count(*)::int FROM public.products WHERE org_id = 'demo-org') AS products,
              (SELECT count(*)::int FROM public.orders WHERE org_id = 'demo-org') AS orders,
              (SELECT count(*)::int FROM public.order_items WHERE org_id = 'demo-org') AS order_items`,
    );
    expect(counts).toEqual({ flat: 12, lines_1nf: 13, customers: 3, categories: 3, products: 4, orders: 8, order_items: 13 });
  });

  it("splits the one-cell, two-product row of order 1006 into two lines (first normal form)", async () => {
    const flat = await sql("SELECT 1 FROM staging.flat_sales WHERE org_id = 'demo-org' AND category_name LIKE '%, %'");
    expect(flat).toHaveLength(1);
    const lines = await sql<{ product_name: string }>(
      `SELECT p.product_name FROM public.order_items i
       JOIN public.products p ON p.org_id = i.org_id AND p.product_id = i.product_id
       WHERE i.org_id = 'demo-org' AND i.order_id = '1006' ORDER BY i.line_no`,
    );
    expect(lines.map((l) => l.product_name).sort()).toEqual(["Desk Organizer", "Gel Pen (blue, box of 12)"]);
  });

  it("stores each fact once: one city per customer and one category row per name (third normal form)", async () => {
    const cities = await sql("SELECT customer_email FROM public.customers WHERE org_id = 'demo-org' GROUP BY customer_email HAVING count(*) > 1");
    expect(cities).toEqual([]);
    const categories = await sql("SELECT category_name FROM public.categories WHERE org_id = 'demo-org' GROUP BY category_name HAVING count(*) > 1");
    expect(categories).toEqual([]);
    // The spreadsheet had the same customer in two cities.
    const flatCities = await sql("SELECT count(DISTINCT customer_city)::int AS n FROM staging.flat_sales WHERE org_id = 'demo-org' AND customer_email = 'amina@khanstationers.example'");
    expect(flatCities[0]).toEqual({ n: 2 });
  });
});
