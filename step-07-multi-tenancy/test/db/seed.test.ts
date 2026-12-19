import { beforeAll, describe, expect, it } from "vitest";
import { pointAtTestDatabase, sql, testDb } from "./support";

// The seed script ran several times before this file started, as a learner would run it
// (test/global-setup.ts). These tests check what it printed and what it left behind.
describe.skipIf(!testDb)("the seed script", () => {
  let orgs: NonNullable<typeof testDb>["orgs"];
  beforeAll(() => {
    orgs = pointAtTestDatabase().orgs;
  });

  // The five final tables and the spreadsheet table the seed script also copies.
  const tables = [
    ["public", "customers"],
    ["public", "categories"],
    ["public", "products"],
    ["public", "orders"],
    ["public", "order_items"],
    ["staging", "flat_sales"],
  ] as const;
  const demoCounts = { customers: 3, categories: 3, products: 4, orders: 8, order_items: 13, flat_sales: 12 };

  async function countsFor(orgId: string) {
    // One query, so one connection to Neon. Schema and table names come from the
    // constant list above, never from input.
    const columns = tables.map(([schema, table]) => `(SELECT count(*)::int FROM ${schema}.${table} WHERE org_id = $1) AS ${table}`);
    const [row] = await sql<Record<string, number>>(`SELECT ${columns.join(", ")}`, [orgId]);
    return row;
  }

  it("copies the demo data into the named company on the first run", () => {
    const run = testDb!.seedAlpha;
    expect(run.exitCode, run.output).toBe(0);
    expect(run.output).toContain("Seeded company 'org-alpha' from 'demo-org'");
    for (const [table, n] of Object.entries(demoCounts)) expect(run.output).toContain(`${table}: ${n}`);
  });

  it("leaves the company with exactly the demo rows, in every table", async () => {
    expect(await countsFor(orgs.alpha)).toEqual(demoCounts);
    expect(await countsFor(orgs.beta)).toEqual(demoCounts);
    // And the demo company itself is untouched by being copied.
    expect(await countsFor("demo-org")).toEqual(demoCounts);
  });

  it("is safe to run again: the second run adds nothing", async () => {
    const run = testDb!.seedAlphaAgain;
    expect(run.exitCode, run.output).toBe(0);
    for (const [, table] of tables) expect(run.output).toContain(`${table}: 0`);
    expect(await countsFor(orgs.alpha)).toEqual(demoCounts);
  });

  it("keeps the ids and relationships: every copied row has the same key as its demo row", async () => {
    const missing = await sql(
      `SELECT order_id, line_no, product_id, quantity, unit_price FROM public.order_items WHERE org_id = 'demo-org'
       EXCEPT
       SELECT order_id, line_no, product_id, quantity, unit_price FROM public.order_items WHERE org_id = $1`,
      [orgs.alpha],
    );
    expect(missing).toEqual([]);
  });

  it("refuses to use the demo company as the target", () => {
    const run = testDb!.seedDemoAsTarget;
    expect(run.exitCode).toBe(1);
    expect(run.output).toContain("source of the copy");
  });

  it("refuses a company id with unsafe characters", () => {
    const run = testDb!.seedBadId;
    expect(run.exitCode).toBe(1);
    expect(run.output).toContain("may only contain letters, digits");
  });

  it("refuses a company that already has different data with the same ids, and changes nothing", async () => {
    const run = testDb!.seedConflict;
    expect(run.exitCode, run.output).toBe(1);
    expect(run.output).toContain("does not match the demo data");
    // The whole copy rolled back: its own customer is still the only row it has.
    const counts = await countsFor(orgs.conflict);
    expect(counts).toEqual({ customers: 1, categories: 0, products: 0, orders: 0, order_items: 0, flat_sales: 0 });
    const [own] = await sql<{ customer_name: string }>("SELECT customer_name FROM public.customers WHERE org_id = $1", [orgs.conflict]);
    expect(own.customer_name).toBe("Someone Else");
  });

  // compare_designs reads staging.flat_sales for the signed-in company, so the seed script
  // must copy the spreadsheet rows as well as the five final tables.
  it("copies the flat spreadsheet rows too, so compare_designs works for a seeded company", async () => {
    expect(testDb!.alphaFlatRowsAfterSeed).toBe(12);
    const missing = await sql(
      `SELECT order_id, customer_name, customer_email, customer_city, product_name, category_name, quantity, unit_price, ordered_at
       FROM staging.flat_sales WHERE org_id = 'demo-org'
       EXCEPT
       SELECT order_id, customer_name, customer_email, customer_city, product_name, category_name, quantity, unit_price, ordered_at
       FROM staging.flat_sales WHERE org_id = $1`,
      [orgs.alpha],
    );
    expect(missing).toEqual([]);
  });

  it("keeps the spreadsheet's own mess when copying it: the same customer in two cities", async () => {
    const [row] = await sql<{ n: number }>(
      "SELECT count(DISTINCT customer_city)::int AS n FROM staging.flat_sales WHERE org_id = $1 AND customer_email = 'amina@khanstationers.example'",
      [orgs.alpha],
    );
    expect(row.n).toBe(2);
  });

  it("does not print the connection string", () => {
    for (const run of Object.values(testDb!).filter((v): v is { exitCode: number; output: string } => typeof v === "object" && v !== null && "output" in v)) {
      expect(run.output).not.toContain("postgres://");
      expect(run.output).not.toContain("postgresql://");
    }
  });
});
