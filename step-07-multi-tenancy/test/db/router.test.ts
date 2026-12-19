import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withDb } from "../../src/db/client";
import { forTenant } from "../../src/db/tenant";
import { callToolAs } from "../helpers";
import { adminSql, identityFor, pointAtTestDatabaseAsRestrictedRole, sqlState, testDb } from "./support";

// The tenant router against the real throwaway databases, run as a role without BYPASSRLS
// (as the Worker's connector is). HYPERDRIVE points at the shared test database and
// HYPERDRIVE_ENTERPRISE at a second, enterprise test database with the same migrations.
const ENTERPRISE = "org-router-enterprise";
const NOT_ALLOWED = "org-router-not-allowed";
const ENTERPRISE_CUSTOMER = "Enterprise Only Customer";

describe.skipIf(!testDb)("the tenant router against a real database", () => {
  let orgs: NonNullable<typeof testDb>["orgs"];

  beforeAll(async () => {
    orgs = pointAtTestDatabaseAsRestrictedRole().orgs;
    // Tiers are written by the owner (it has BYPASSRLS on Neon), never by the Worker.
    await adminSql(
      `INSERT INTO public.tenants (org_id, tier, database_binding) VALUES
         ($1, 'enterprise', 'HYPERDRIVE_ENTERPRISE'),
         ($2, 'enterprise', 'HYPERDRIVE_SOMEONE_ELSE')`,
      [ENTERPRISE, NOT_ALLOWED],
    );
    // The enterprise company's data lives only in its own database: one customer and one order.
    for (const [statement, params] of [
      ["INSERT INTO public.categories (org_id, category_id, category_name) VALUES ($1, 1, 'Enterprise')", [ENTERPRISE]],
      ["INSERT INTO public.products (org_id, product_id, product_name, category_id, catalog_price) VALUES ($1, 1, 'Enterprise Widget', 1, 10)", [ENTERPRISE]],
      [
        "INSERT INTO public.customers (org_id, customer_id, customer_name, customer_email, customer_city) VALUES ($1, 1, $2, 'ent@example.com', 'Lahore')",
        [ENTERPRISE, ENTERPRISE_CUSTOMER],
      ],
      ["INSERT INTO public.orders (org_id, order_id, customer_id, order_date) VALUES ($1, 'ENT-1', 1, now())", [ENTERPRISE]],
      ["INSERT INTO public.order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, 'ENT-1', 1, 1, 2, 10)", [ENTERPRISE]],
    ] as const) {
      await adminSql(statement, [...params], "enterprise");
    }
  });

  afterAll(async () => {
    if (!testDb) return;
    await adminSql("DELETE FROM public.tenants WHERE org_id = ANY($1)", [[ENTERPRISE, NOT_ALLOWED, "org-router-bad"]]);
  });

  it("keeps the enterprise company's rows out of the shared database", async () => {
    expect(await adminSql("SELECT 1 FROM public.orders WHERE org_id = $1", [ENTERPRISE])).toEqual([]);
    expect(await adminSql("SELECT 1 FROM public.orders WHERE org_id = $1", [ENTERPRISE], "enterprise")).toHaveLength(1);
  });

  it("keeps a company with no tenants row on the shared database", async () => {
    const seen = await forTenant({ orgId: orgs.alpha }, async (db) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM public.orders")).rows[0]!.n, { readOnly: true });
    expect(seen).toBeGreaterThan(0);
  });

  it("sends an enterprise company's queries to its own database, and none to the shared one", async () => {
    // Which database answered: each one is a different throwaway database.
    const answeredBy = await forTenant({ orgId: ENTERPRISE }, async (db) => (await db.query<{ d: string }>("SELECT current_database() AS d")).rows[0]!.d, {
      readOnly: true,
    });
    expect(answeredBy).toBe(new URL(testDb!.enterpriseUrl).pathname.slice(1));
    expect(answeredBy).not.toBe(new URL(testDb!.url).pathname.slice(1));
  });

  it("serves an enterprise company's tool from its own database's rows", async () => {
    const reply = await callToolAs(identityFor(ENTERPRISE), "list_orders", {});
    expect(reply.result?.isError, JSON.stringify(reply)).toBeUndefined();
    const page = reply.result!.structuredContent as { orders: { orderId: string; customer: string }[]; totalMatching: number };
    expect(page.orders).toEqual([expect.objectContaining({ orderId: "ENT-1", customer: ENTERPRISE_CUSTOMER })]);
    expect(page.totalMatching).toBe(1);
  });

  it("refuses an enterprise company whose database binding is missing, and never runs its queries", async () => {
    const bindings = env as unknown as Record<string, unknown>;
    const saved = bindings.HYPERDRIVE_ENTERPRISE;
    bindings.HYPERDRIVE_ENTERPRISE = undefined;
    try {
      let ran = false;
      await expect(
        forTenant({ orgId: ENTERPRISE }, async () => {
          ran = true;
        }),
      ).rejects.toThrow(/HYPERDRIVE_ENTERPRISE binding is not configured/);
      expect(ran).toBe(false);
    } finally {
      bindings.HYPERDRIVE_ENTERPRISE = saved;
    }
  });

  it("refuses an enterprise company whose binding is not on the allow-list", async () => {
    let ran = false;
    await expect(
      forTenant({ orgId: NOT_ALLOWED }, async () => {
        ran = true;
      }),
    ).rejects.toThrow(/allow-list/);
    expect(ran).toBe(false);
  });

  it("gives a tool of an unrouted enterprise company an error, not the shared database's rows", async () => {
    const reply = await callToolAs(identityFor(NOT_ALLOWED), "list_orders", {});
    expect(reply.result?.isError).toBe(true);
    expect(reply.result!.structuredContent).toBeUndefined();
  });

  it("shows a company only its own tenants row", async () => {
    // Read straight through the restricted role (not forTenant, which would refuse the
    // unrouted enterprise company before reading).
    const visibleTo = (org: string) =>
      withDb(async (db) => {
        await db.query("BEGIN READ ONLY");
        try {
          await db.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
          return (await db.query<{ org_id: string }>("SELECT org_id FROM public.tenants ORDER BY 1")).rows.map((r) => r.org_id);
        } finally {
          await db.query("ROLLBACK").catch(() => {});
        }
      });
    expect(await visibleTo(ENTERPRISE)).toEqual([ENTERPRISE]);
    expect(await visibleTo(orgs.alpha)).toEqual([]);
  });

  it("does not let the Worker's role change a tier", async () => {
    await withDb(async (db) => {
      await db.query("BEGIN");
      try {
        await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgs.alpha]);
        expect(await sqlState(db, "INSERT INTO public.tenants (org_id, tier) VALUES ($1, 'shared')", [orgs.alpha])).toBe("42501");
        expect(await sqlState(db, "UPDATE public.tenants SET tier = 'shared' WHERE org_id = $1", [orgs.alpha])).toBe("42501");
        expect(await sqlState(db, "DELETE FROM public.tenants WHERE org_id = $1", [orgs.alpha])).toBe("42501");
      } finally {
        await db.query("ROLLBACK").catch(() => {});
      }
    });
  });

  it("refuses a tier and binding that do not match", async () => {
    // As the owner: the table's CHECK holds whoever writes.
    const attempt = async (tier: string, binding: string | null) =>
      adminSql("INSERT INTO public.tenants (org_id, tier, database_binding) VALUES ('org-router-bad', $1, $2)", [tier, binding]).then(
        () => null,
        (err: { code?: string }) => err.code ?? "unknown",
      );
    expect(await attempt("shared", "HYPERDRIVE_ENTERPRISE")).toBe("23514");
    expect(await attempt("enterprise", null)).toBe("23514");
    expect(await attempt("enterprise", "not-a-binding")).toBe("23514");
    expect(await attempt("gold", null)).toBe("23514");
  });
});
