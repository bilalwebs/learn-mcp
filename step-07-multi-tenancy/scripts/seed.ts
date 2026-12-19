// Seed script: copies the demo company's sales data into YOUR company, so the account
// you sign in with can see it.
//
//   npm run db:seed -- <your-company-id>
//
// Your company id is the id of your organization in the auth database (D1, table
// "organization"). It is the same value the server reads from your sign-in token.
//
// The demo data is the company 'demo-org', loaded by migrations 0001 to 0004. This
// script copies its rows in the final tables (customers, categories, products, orders,
// order_items) to the company you name, with the same ids and the same relationships.
// It also copies the demo company's rows of staging.flat_sales, the original messy
// spreadsheet, because the compare_designs tool reads it for the signed-in company.
// It is safe to run more than once: rows that are already there are left alone.
//
// It runs on your machine, never in the Worker, and prints no connection string.
import pg from "pg";

const DEMO_ORG = "demo-org";

// A company id is used only as a query parameter, never joined into SQL text. This
// check is for typos: Better Auth ids are letters, digits, '_' and '-'.
const ORG_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

// Each table, parents first so the foreign keys are satisfied, with the columns to copy
// (everything except org_id, which is replaced) and the key that makes a row unique.
// The spreadsheet table has no key, like a spreadsheet: it is copied row by row, and a
// row counts as already there when every column matches.
interface SeedTable {
  schema: "public" | "staging";
  name: string;
  columns: readonly string[];
  key?: readonly string[];
}
const TABLES: readonly SeedTable[] = [
  { schema: "public", name: "customers", columns: ["customer_id", "customer_name", "customer_email", "customer_city"], key: ["customer_id"] },
  { schema: "public", name: "categories", columns: ["category_id", "category_name"], key: ["category_id"] },
  { schema: "public", name: "products", columns: ["product_id", "product_name", "category_id", "catalog_price"], key: ["product_id"] },
  { schema: "public", name: "orders", columns: ["order_id", "customer_id", "order_date"], key: ["order_id"] },
  { schema: "public", name: "order_items", columns: ["order_id", "line_no", "product_id", "quantity", "unit_price"], key: ["order_id", "line_no"] },
  {
    schema: "staging",
    name: "flat_sales",
    columns: ["order_id", "customer_name", "customer_email", "customer_city", "product_name", "category_name", "quantity", "unit_price", "ordered_at"],
  },
];

function loadDatabaseUrl(): string {
  if (!process.env.DATABASE_URL) {
    try {
      process.loadEnvFile(".dev.vars");
    } catch {
      // No .dev.vars: the check below explains what to do.
    }
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is not set. Add it to .dev.vars (see .dev.vars.example).");
    process.exit(1);
  }
  return url;
}

function readTargetOrg(): string {
  const orgId = process.argv[2];
  if (!orgId) {
    console.error("Usage: npm run db:seed -- <your-company-id>");
    process.exit(1);
  }
  if (!ORG_ID_PATTERN.test(orgId)) {
    console.error("The company id may only contain letters, digits, '_' and '-' (at most 128 characters).");
    process.exit(1);
  }
  if (orgId === DEMO_ORG) {
    console.error(`'${DEMO_ORG}' is the source of the copy. Give the id of your own company.`);
    process.exit(1);
  }
  return orgId;
}

// Row-level security (migration 0007) limits every statement to ONE company, set per
// transaction with set_config('app.tenant_id', $1, true), the same way the Worker does it
// (src/db/tenant.ts). It applies to this script too: the table owner is subject to it
// because the policies are FORCEd, unless its role carries BYPASSRLS. So the copy cannot be
// one statement that reads the demo rows and writes the new company's rows. It is two
// steps: read the demo company's rows while acting as the demo company, then write them
// while acting as the target company.
async function setCompany(db: pg.Client, orgId: string): Promise<void> {
  await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
}
type SeedRow = Record<string, unknown>;
// All of a company's rows in one table, as JSON text, while acting as that company. It stays
// text (not parsed into JavaScript) on its way back into the database, because JavaScript
// numbers would drop a price's trailing zero (4.80 would come back as 4.8).
async function readRowsJson(db: pg.Client, table: SeedTable, orgId: string): Promise<string> {
  await setCompany(db, orgId);
  // Schema and table names come from the constant list above, never from input.
  const result = await db.query<{ rows: string }>(
    `SELECT coalesce(json_agg(row_to_json(d)), '[]'::json)::text AS rows FROM ${table.schema}.${table.name} d WHERE d.org_id = $1`,
    [orgId],
  );
  return result.rows[0]!.rows;
}
async function readRows(db: pg.Client, table: SeedTable, orgId: string): Promise<SeedRow[]> {
  return JSON.parse(await readRowsJson(db, table, orgId)) as SeedRow[];
}
const rowKey = (table: SeedTable, row: SeedRow): string => JSON.stringify(table.columns.map((c) => row[c]));
// Copy one table's demo rows to the target company. Rows that already exist (same
// key) are skipped, which is what makes a second run harmless. Returns how many rows
// were added this time.
async function copyTable(db: pg.Client, table: SeedTable, target: string): Promise<number> {
  const demoRows = await readRowsJson(db, table, DEMO_ORG);
  await setCompany(db, target);
  // Schema, table and column names come from the constant list above, never from input.
  const qualified = `${table.schema}.${table.name}`;
  const cols = table.columns.join(", ");
  // json_populate_recordset turns the demo rows (passed as one JSON parameter) back into
  // typed rows of this table, so numbers and timestamps keep their types.
  if (table.key) {
    const conflictKey = ["org_id", ...table.key].join(", ");
    const result = await db.query(
      `INSERT INTO ${qualified} (org_id, ${cols})
       SELECT $1, ${cols} FROM json_populate_recordset(null::${qualified}, $2::json)
       ON CONFLICT (${conflictKey}) DO NOTHING`,
      [target, demoRows],
    );
    return result.rowCount ?? 0;
  }
  // No key to conflict on: add the demo rows the company does not have yet. Every column
  // is NOT NULL, so plain equality is enough to tell whether a row is already there.
  const same = table.columns.map((c) => `t.${c} = d.${c}`).join(" AND ");
  const result = await db.query(
    `INSERT INTO ${qualified} (org_id, ${cols})
     SELECT $1, ${table.columns.map((c) => `d.${c}`).join(", ")}
     FROM json_populate_recordset(null::${qualified}, $2::json) d
     WHERE NOT EXISTS (SELECT 1 FROM ${qualified} t WHERE t.org_id = $1 AND ${same})`,
    [target, demoRows],
  );
  return result.rowCount ?? 0;
}
// After copying, the target's rows must be the demo's rows: same count, and no demo
// row missing from the target or different in it. This catches a target company that
// already had its own data with the same ids, which "skip if present" would otherwise
// hide, leaving order lines that point at someone else's product.
async function verifyCopy(db: pg.Client, table: SeedTable, target: string): Promise<void> {
  const qualified = `${table.schema}.${table.name}`;
  const demoRows = await readRows(db, table, DEMO_ORG);
  const targetRows = await readRows(db, table, target);
  const have = new Set(targetRows.map((r) => rowKey(table, r)));
  const missing = demoRows.filter((r) => !have.has(rowKey(table, r))).length;
  if (demoRows.length !== targetRows.length || missing !== 0) {
    throw new Error(
      `${qualified} in company '${target}' does not match the demo data ` +
        `(demo ${demoRows.length} rows, company ${targetRows.length} rows, ${missing} demo rows missing or different). ` +
        "That company probably has its own data with the same ids. Nothing was changed.",
    );
  }
}
async function main(): Promise<void> {
  const target = readTargetOrg();
  const client = new pg.Client({ connectionString: loadDatabaseUrl() });
  // Without a listener, a dropped connection is an unhandled 'error' event.
  client.on("error", (err) => console.error("Connection error:", err.message));
  await client.connect();
  try {
    // All six tables in one transaction: the copy is complete or it does not happen.
    await client.query("BEGIN");
    try {
      await setCompany(client, DEMO_ORG);
      const demoRows = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM public.customers WHERE org_id = $1", [DEMO_ORG]);
      if (demoRows.rows[0]!.n === 0) {
        await client.query("ROLLBACK");
        console.error(`No demo data found for '${DEMO_ORG}'. Run npm run db:migrate first.`);
        process.exitCode = 1;
        return;
      }
      const added: string[] = [];
      for (const table of TABLES) {
        const n = await copyTable(client, table, target);
        added.push(`${table.name}: ${n}`);
      }
      for (const table of TABLES) await verifyCopy(client, table, target);
      await client.query("COMMIT");
      console.log(`Seeded company '${target}' from '${DEMO_ORG}'. Rows added this run:`);
      for (const line of added) console.log(`  ${line}`);
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    }
  } finally {
    await client.end().catch(() => {});
  }
}
main().catch((err) => {
  console.error("Seed failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
