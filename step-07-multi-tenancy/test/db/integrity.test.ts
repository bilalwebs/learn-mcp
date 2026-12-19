import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../../src/db/tenant";
import { inRolledBackTransaction, pointAtTestDatabase, sql, sqlState, testDb } from "./support";

// Foreign keys, constraints and historical prices, checked on the real tables. Anything
// that writes runs in a transaction that is always rolled back.
describe.skipIf(!testDb)("foreign-key integrity", () => {
  let orgs: NonNullable<typeof testDb>["orgs"];
  beforeAll(() => {
    orgs = pointAtTestDatabase().orgs;
  });

  it("has no orphan rows in any relationship, for any company", async () => {
    const [orphans] = await sql<Record<string, number>>(`
      SELECT
        (SELECT count(*)::int FROM public.products p LEFT JOIN public.categories c ON c.org_id = p.org_id AND c.category_id = p.category_id WHERE c.category_id IS NULL) AS products_without_category,
        (SELECT count(*)::int FROM public.orders o LEFT JOIN public.customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id WHERE c.customer_id IS NULL) AS orders_without_customer,
        (SELECT count(*)::int FROM public.order_items i LEFT JOIN public.orders o ON o.org_id = i.org_id AND o.order_id = i.order_id WHERE o.order_id IS NULL) AS items_without_order,
        (SELECT count(*)::int FROM public.order_items i LEFT JOIN public.products p ON p.org_id = i.org_id AND p.product_id = i.product_id WHERE p.product_id IS NULL) AS items_without_product`);
    expect(orphans).toEqual({ products_without_category: 0, orders_without_customer: 0, items_without_order: 0, items_without_product: 0 });
  });

  it("starts every primary key with org_id and puts org_id in every foreign key", async () => {
    const rows = await sql<{ tbl: string; contype: string; def: string }>(
      `SELECT conrelid::regclass::text AS tbl, contype::text, pg_get_constraintdef(oid) AS def
       FROM pg_constraint
       WHERE connamespace = 'public'::regnamespace AND contype IN ('p', 'f')
         AND conrelid::regclass::text IN ('customers', 'categories', 'products', 'orders', 'order_items')`,
    );
    const primaryKeys = rows.filter((r) => r.contype === "p");
    const foreignKeys = rows.filter((r) => r.contype === "f");
    expect(primaryKeys).toHaveLength(5);
    expect(foreignKeys).toHaveLength(4);
    for (const pk of primaryKeys) expect(pk.def, pk.tbl).toMatch(/^PRIMARY KEY \(org_id, /);
    for (const fk of foreignKeys) expect(fk.def, fk.tbl).toMatch(/^FOREIGN KEY \(org_id, .*\) REFERENCES \w+\(org_id, /);
  });

  it("refuses an order line that points at another company's product", async () => {
    await inRolledBackTransaction(async (db) => {
      // Both companies have products 1 to 4, so a clash would hide the leak. Create a
      // product only org-alpha has, then try to sell it on a line of org-beta's order.
      await db.query(
        `INSERT INTO public.products (org_id, product_id, product_name, category_id, catalog_price)
         VALUES ($1, 99, 'Alpha Only Item', 1, 1.00)`,
        [orgs.alpha],
      );
      const code = await sqlState(
        db,
        `INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
         VALUES ($1, '1001', 50, 99, 1, 1.00)`,
        [orgs.beta],
      );
      expect(code).toBe("23503"); // foreign_key_violation
    });
  });

  it("refuses an order for another company's customer", async () => {
    await inRolledBackTransaction(async (db) => {
      await db.query(
        `INSERT INTO public.customers (org_id, customer_id, customer_name, customer_email, customer_city)
         VALUES ($1, 99, 'Alpha Only Buyer', 'only@alpha.example', 'Lahore')`,
        [orgs.alpha],
      );
      const code = await sqlState(
        db,
        `INSERT INTO public.orders (org_id, order_id, customer_id, order_date) VALUES ($1, '9999', 99, now())`,
        [orgs.beta],
      );
      expect(code).toBe("23503");
    });
  });

  it("refuses a bad quantity, a negative price and a duplicate email in the same company", async () => {
    await inRolledBackTransaction(async (db) => {
      const line = (qty: number, price: number) =>
        sqlState(
          db,
          `INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, '1001', 60, 1, $2, $3)`,
          [orgs.alpha, qty, price],
        );
      expect(await line(-3, 1)).toBe("23514"); // check_violation: quantity above zero
      expect(await line(0, 1)).toBe("23514");
      expect(await line(1, -1)).toBe("23514"); // check_violation: price not negative
      expect(
        await sqlState(
          db,
          `INSERT INTO public.customers (org_id, customer_id, customer_name, customer_email, customer_city)
           SELECT org_id, 98, 'Copy', customer_email, 'Lahore' FROM public.customers WHERE org_id = $1 AND customer_id = 1`,
          [orgs.alpha],
        ),
      ).toBe("23505"); // unique_violation
    });
  });

  it("allows the same email in two companies, because uniqueness is per company", async () => {
    // alpha and beta were seeded from the same demo rows, so they share every email.
    const rows = await sql<{ n: number }>(
      "SELECT count(DISTINCT org_id)::int AS n FROM public.customers WHERE customer_email = 'amina@khanstationers.example'",
    );
    expect(rows[0].n).toBeGreaterThanOrEqual(3); // demo-org, org-alpha, org-beta
  });

  it("refuses a delete that would leave order lines without their order", async () => {
    await inRolledBackTransaction(async (db) => {
      expect(await sqlState(db, "DELETE FROM public.orders WHERE org_id = $1 AND order_id = '1001'", [orgs.alpha])).toBe("23503");
      expect(await sqlState(db, "DELETE FROM public.products WHERE org_id = $1 AND product_id = 1", [orgs.alpha])).toBe("23503");
    });
  });

  it("runs the tools' read-only transactions so that a write is refused by the database itself", async () => {
    // If a query in sales-queries.ts ever contained a write, this is what would stop it.
    await expect(
      forTenant({ orgId: orgs.alpha }, (db) => db.query("UPDATE public.products SET catalog_price = 0 WHERE org_id = $1", [orgs.alpha]), { readOnly: true }),
    ).rejects.toMatchObject({ code: "25006" }); // read_only_sql_transaction
  });
});

describe.skipIf(!testDb)("historical prices are preserved", () => {
  let orgs: NonNullable<typeof testDb>["orgs"];
  beforeAll(() => {
    orgs = pointAtTestDatabase().orgs;
  });

  it("keeps on every order line the quantity and price from the first-normal-form data", async () => {
    const different = await sql(
      `SELECT s.order_id, s.line_no FROM staging.sales_1nf s
       LEFT JOIN public.order_items i ON i.org_id = s.org_id AND i.order_id = s.order_id AND i.line_no = s.line_no
       WHERE s.org_id = 'demo-org' AND (i.line_no IS NULL OR i.unit_price <> s.unit_price OR i.quantity <> s.quantity)`,
    );
    expect(different).toEqual([]);
  });

  it("totals the same before and after normalization: 1342.20", async () => {
    const [row] = await sql<{ source: string; final: string; alpha: string }>(
      `SELECT (SELECT sum(quantity * unit_price) FROM staging.sales_1nf WHERE org_id = 'demo-org')::text AS source,
              (SELECT sum(quantity * unit_price) FROM public.order_items WHERE org_id = 'demo-org')::text AS final,
              (SELECT sum(quantity * unit_price) FROM public.order_items WHERE org_id = $1)::text AS alpha`,
      [orgs.alpha],
    );
    expect(row).toEqual({ source: "1342.20", final: "1342.20", alpha: "1342.20" });
  });

  it("shows old prices next to today's catalog price: the copy paper sold at 4.50 and 4.80, catalog 4.80", async () => {
    const rows = await sql<{ order_id: string; unit_price: string; catalog_price: string }>(
      `SELECT i.order_id, i.unit_price::text, p.catalog_price::text
       FROM public.order_items i JOIN public.products p ON p.org_id = i.org_id AND p.product_id = i.product_id
       WHERE i.org_id = $1 AND p.product_name LIKE 'A4%' ORDER BY i.order_id`,
      [orgs.alpha],
    );
    expect(rows.map((r) => [r.order_id, r.unit_price, r.catalog_price])).toEqual([
      ["1001", "4.50", "4.80"],
      ["1002", "4.50", "4.80"],
      ["1003", "4.50", "4.80"],
      ["1005", "4.80", "4.80"],
      ["1008", "4.80", "4.80"],
    ]);
  });

  it("does not rewrite history when the catalog price changes", async () => {
    await inRolledBackTransaction(async (db) => {
      const total = async () =>
        (await db.query<{ t: string }>("SELECT sum(quantity * unit_price)::text AS t FROM public.order_items WHERE org_id = $1", [orgs.alpha])).rows[0].t;
      const before = await total();
      await db.query("UPDATE public.products SET catalog_price = 99.99 WHERE org_id = $1", [orgs.alpha]);
      expect(await total()).toBe(before);
    });
    // And nothing was kept: the catalog price is back to what the seed wrote.
    const [row] = await sql<{ catalog_price: string }>("SELECT catalog_price::text FROM public.products WHERE org_id = $1 AND product_id = 1", [orgs.alpha]);
    expect(row.catalog_price).toBe("4.80");
  });
});
