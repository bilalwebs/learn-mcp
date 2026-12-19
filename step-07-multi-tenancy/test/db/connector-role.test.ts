import { beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { inRolledBackTransaction, pointAtTestDatabase, sql, sqlState, testDb } from "./support";

// The connector role (migrations 0005 and 0006) is the role the deployed Worker connects as.
// These tests check what it is (its attributes), what it was granted (the privilege matrix)
// and what it can really do (statements run as that role). Anything that runs as the role
// happens in a transaction that is always rolled back.
const ROLE = "connector";

// The five final tables the Worker reads and writes, and the spreadsheet table it only reads.
const BUSINESS_TABLES = ["customers", "categories", "products", "orders", "order_items"].map((t) => `public.${t}`);
// staging.flat_sales for compare_designs, and tenants for the tenant router (migration 0008).
const READ_ONLY_TABLES = ["staging.flat_sales", "public.tenants"];
// Tables no tool reads, so the role has no privilege on them.
const NO_ACCESS_TABLES = [
  "staging.sales_1nf",
  "staging.customers_2nf",
  "staging.products_2nf",
  "staging.orders_2nf",
  "staging.order_items_2nf",
  "public.schema_migrations",
];

async function hasPrivilege(object: string, privilege: string): Promise<boolean> {
  const [row] = await sql<{ ok: boolean }>("SELECT has_table_privilege($1::name, $2::text, $3::text) AS ok", [ROLE, object, privilege]);
  return row!.ok;
}

// Run `run` as the connector role, inside a transaction that is rolled back. The owner may
// grant itself the role for this transaction only (the grant is rolled back with it), so the
// test needs no password for the connector and leaves nothing behind.
async function asConnector<T>(run: (db: pg.Client) => Promise<T>): Promise<T> {
  return inRolledBackTransaction(async (db) => {
    await db.query(`GRANT ${ROLE} TO CURRENT_USER`);
    await db.query(`SET LOCAL ROLE ${ROLE}`);
    // Row-level security applies to the connector: with no company set it can write nothing,
    // so act as the company the write test below uses, the way forTenant does.
    await db.query("SELECT set_config('app.tenant_id', 'org-connector-test', true)");
    return run(db);
  });
}

const INSUFFICIENT_PRIVILEGE = "42501";

describe.skipIf(!testDb)("the connector role", () => {
  beforeAll(() => {
    pointAtTestDatabase();
  });

  describe("attributes", () => {
    it("exists and can log in", async () => {
      const [role] = await sql<{ rolcanlogin: boolean }>("SELECT rolcanlogin FROM pg_roles WHERE rolname = $1", [ROLE]);
      expect(role, "migration 0005 should have created the role").toBeDefined();
      expect(role!.rolcanlogin).toBe(true);
    });

    it("has no BYPASSRLS, so row-level security always applies to it", async () => {
      const [role] = await sql<{ rolbypassrls: boolean }>("SELECT rolbypassrls FROM pg_roles WHERE rolname = $1", [ROLE]);
      expect(role!.rolbypassrls).toBe(false);
    });

    it("is not a superuser and cannot create databases, roles or replication", async () => {
      const [role] = await sql<Record<string, boolean>>(
        "SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication FROM pg_roles WHERE rolname = $1",
        [ROLE],
      );
      expect(role).toEqual({ rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false });
    });

    it("is a member of no role (so no neon_superuser, and no pg_write_all_data)", async () => {
      const [row] = await sql<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_auth_members m
         JOIN pg_roles r ON r.oid = m.member
         WHERE r.rolname = $1`,
        [ROLE],
      );
      expect(row!.n).toBe(0);
    });

    it("owns nothing, because only an owner can ALTER or DROP an object", async () => {
      const [row] = await sql<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_class c
         JOIN pg_roles r ON r.oid = c.relowner
         WHERE r.rolname = $1`,
        [ROLE],
      );
      expect(row!.n).toBe(0);
    });
  });

  describe("privileges", () => {
    it.each(BUSINESS_TABLES)("%s: SELECT, INSERT, UPDATE and DELETE, nothing else", async (table) => {
      for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
        expect(await hasPrivilege(table, privilege), `${privilege} on ${table}`).toBe(true);
      }
      for (const privilege of ["TRUNCATE", "REFERENCES", "TRIGGER"]) {
        expect(await hasPrivilege(table, privilege), `${privilege} on ${table}`).toBe(false);
      }
    });

    it.each(READ_ONLY_TABLES)("%s: SELECT only", async (table) => {
      expect(await hasPrivilege(table, "SELECT")).toBe(true);
      for (const privilege of ["INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) {
        expect(await hasPrivilege(table, privilege), `${privilege} on ${table}`).toBe(false);
      }
    });

    // public.company_settings (migration 0009): the Worker reads and saves its own company's
    // settings, but never deletes or truncates them.
    it("public.company_settings: SELECT, INSERT and UPDATE, but no DELETE or TRUNCATE", async () => {
      for (const privilege of ["SELECT", "INSERT", "UPDATE"]) {
        expect(await hasPrivilege("public.company_settings", privilege), `${privilege} on public.company_settings`).toBe(true);
      }
      for (const privilege of ["DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) {
        expect(await hasPrivilege("public.company_settings", privilege), `${privilege} on public.company_settings`).toBe(false);
      }
    });

    it.each(NO_ACCESS_TABLES)("%s: no privilege at all", async (table) => {
      for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) {
        expect(await hasPrivilege(table, privilege), `${privilege} on ${table}`).toBe(false);
      }
    });

    it("can use the staging schema, but cannot create anything in any schema or in the database", async () => {
      const [row] = await sql<Record<string, boolean>>(
        `SELECT has_schema_privilege($1::name, 'staging', 'USAGE') AS staging_usage,
                has_schema_privilege($1::name, 'public', 'CREATE') AS public_create,
                has_schema_privilege($1::name, 'staging', 'CREATE') AS staging_create,
                has_database_privilege($1::name, current_database(), 'CREATE') AS database_create`,
        [ROLE],
      );
      expect(row).toEqual({ staging_usage: true, public_create: false, staging_create: false, database_create: false });
    });

    it("needs no sequence privileges, because the business schemas have no sequences", async () => {
      const sequences = await sql(
        `SELECT n.nspname, c.relname FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE c.relkind = 'S' AND n.nspname IN ('public', 'staging')`,
      );
      expect(sequences).toEqual([]);
    });
  });

  describe("behaviour, run as the role", () => {
    it("can read the business tables and the spreadsheet table", async () => {
      await asConnector(async (db) => {
        for (const table of [...BUSINESS_TABLES, ...READ_ONLY_TABLES]) {
          expect(await sqlState(db, `SELECT count(*) FROM ${table}`), table).toBeNull();
        }
      });
    });

    it("can insert, update and delete a business row", async () => {
      await asConnector(async (db) => {
        const org = "org-connector-test";
        const insert = await db.query(
          `INSERT INTO public.customers (org_id, customer_id, customer_name, customer_email, customer_city)
           VALUES ($1, 1, 'Connector Test', 'connector@test.example', 'Lahore')`,
          [org],
        );
        expect(insert.rowCount).toBe(1);
        const update = await db.query("UPDATE public.customers SET customer_city = 'Karachi' WHERE org_id = $1 AND customer_id = 1", [org]);
        expect(update.rowCount).toBe(1);
        const del = await db.query("DELETE FROM public.customers WHERE org_id = $1 AND customer_id = 1", [org]);
        expect(del.rowCount).toBe(1);
      });
    });

    it("cannot write to the spreadsheet table", async () => {
      await asConnector(async (db) => {
        expect(await sqlState(db, "DELETE FROM staging.flat_sales WHERE org_id = 'nobody'")).toBe(INSUFFICIENT_PRIVILEGE);
        expect(await sqlState(db, "UPDATE staging.flat_sales SET customer_city = 'x' WHERE org_id = 'nobody'")).toBe(INSUFFICIENT_PRIVILEGE);
      });
    });

    it("cannot read tables it was not granted", async () => {
      await asConnector(async (db) => {
        expect(await sqlState(db, "SELECT 1 FROM public.schema_migrations")).toBe(INSUFFICIENT_PRIVILEGE);
        expect(await sqlState(db, "SELECT 1 FROM staging.sales_1nf")).toBe(INSUFFICIENT_PRIVILEGE);
      });
    });

    it.each([
      ["TRUNCATE", "TRUNCATE public.orders"],
      ["ALTER", "ALTER TABLE public.orders ADD COLUMN note TEXT"],
      ["DROP", "DROP TABLE public.order_items"],
      ["CREATE TABLE", "CREATE TABLE public.connector_made_this (id INTEGER)"],
      ["CREATE SCHEMA", "CREATE SCHEMA connector_made_this"],
    ])("cannot %s", async (_name, statement) => {
      await asConnector(async (db) => {
        expect(await sqlState(db, statement)).toBe(INSUFFICIENT_PRIVILEGE);
      });
    });

    it("cannot switch to a more powerful role or turn on BYPASSRLS for itself", async () => {
      await asConnector(async (db) => {
        expect(await sqlState(db, "ALTER ROLE connector BYPASSRLS")).toBe(INSUFFICIENT_PRIVILEGE);
        expect(await sqlState(db, "CREATE ROLE connector_made_this")).toBe(INSUFFICIENT_PRIVILEGE);
      });
    });
  });
});
