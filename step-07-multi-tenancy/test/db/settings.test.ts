import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Identity } from "../../src/identity";
import { clearCompanySettingsCache, getCompanySettings, updateCompanySettings } from "../../src/settings";
import { tenantKey } from "../../src/tenant-scope";
import { callToolAs } from "../helpers";
import { adminSql, pointAtTestDatabaseAsRestrictedRole, testDb } from "./support";

// Company settings against the run's throwaway databases, as the restricted role (no BYPASSRLS),
// with the Worker's real KV binding (a local namespace in tests). Neon is the source of truth;
// KV caches it under org:<orgId>:settings.

const ACME = "org-set-acme";
const BETA = "org-set-beta";
const ENTERPRISE = "org-set-enterprise";
const DEFAULTS = { currency: "USD", fiscalYearStart: 1, salesThreshold: 0 };

const kvGet = (orgId: string) => env.SETTINGS.get(tenantKey(orgId, "settings"), "json");
const row = (orgId: string, database: "shared" | "enterprise" = "shared") =>
  adminSql<{ currency: string; fiscal_year_start: number; sales_threshold: string }>(
    "SELECT currency, fiscal_year_start, sales_threshold::text FROM public.company_settings WHERE org_id = $1",
    [orgId],
    database,
  );

describe.skipIf(!testDb)("company settings", () => {
  beforeAll(async () => {
    pointAtTestDatabaseAsRestrictedRole();
    await adminSql("INSERT INTO public.tenants (org_id, tier, database_binding) VALUES ($1, 'enterprise', 'HYPERDRIVE_ENTERPRISE')", [ENTERPRISE]);
  });

  afterAll(async () => {
    if (!testDb) return;
    await adminSql("DELETE FROM public.tenants WHERE org_id = $1", [ENTERPRISE]);
    await adminSql("DELETE FROM public.company_settings WHERE org_id = ANY($1)", [[ACME, BETA]]);
    await adminSql("DELETE FROM public.company_settings WHERE org_id = $1", [ENTERPRISE], "enterprise");
  });

  describe("the data layer", () => {
    it("gives a company with no row the defaults, and caches them under the company's key", async () => {
      expect(await getCompanySettings({ orgId: ACME })).toEqual(DEFAULTS);
      expect(await row(ACME)).toEqual([]);
      expect(await kvGet(ACME)).toEqual(DEFAULTS);
      // Only this company's key: the bare key is never used.
      expect(await env.SETTINGS.get("settings")).toBeNull();
    });

    it("writes Neon first, clears the cache, and the next read loads the new values from Neon", async () => {
      await getCompanySettings({ orgId: ACME }); // fills the cache
      const saved = await updateCompanySettings({ orgId: ACME }, { currency: "PKR", salesThreshold: 2500.5 });
      expect(saved).toEqual({ currency: "PKR", fiscalYearStart: 1, salesThreshold: 2500.5 });
      expect(await row(ACME)).toEqual([{ currency: "PKR", fiscal_year_start: 1, sales_threshold: "2500.5" }]);
      // The update never writes KV with new values: it deletes the entry.
      expect(await kvGet(ACME)).toBeNull();
      expect(await getCompanySettings({ orgId: ACME })).toEqual(saved);
      expect(await kvGet(ACME)).toEqual(saved);
    });

    it("changes only the settings it is given", async () => {
      await updateCompanySettings({ orgId: ACME }, { fiscalYearStart: 7 });
      expect(await getCompanySettings({ orgId: ACME })).toEqual({ currency: "PKR", fiscalYearStart: 7, salesThreshold: 2500.5 });
    });

    it("keeps two companies' settings and cache entries apart", async () => {
      await updateCompanySettings({ orgId: BETA }, { currency: "EUR" });
      expect(await getCompanySettings({ orgId: BETA })).toMatchObject({ currency: "EUR" });
      expect(await getCompanySettings({ orgId: ACME })).toMatchObject({ currency: "PKR" });
      expect(await kvGet(BETA)).toMatchObject({ currency: "EUR" });
      expect(await kvGet(ACME)).toMatchObject({ currency: "PKR" });
    });

    it("lets row-level security hide another company's row even from a query that asks for it", async () => {
      // Acting as Beta, there is no Acme row to see.
      const { forTenant } = await import("../../src/db/tenant");
      const seen = await forTenant({ orgId: BETA }, async (db) => (await db.query("SELECT org_id FROM public.company_settings")).rows, { readOnly: true });
      expect(seen).toEqual([{ org_id: BETA }]);
    });

    it.each([
      ["a lower-case currency", { currency: "usd" }],
      ["a four-letter currency", { currency: "USDT" }],
      ["month 0", { fiscalYearStart: 0 }],
      ["month 13", { fiscalYearStart: 13 }],
      ["a month that is not whole", { fiscalYearStart: 2.5 }],
      ["a negative threshold", { salesThreshold: -1 }],
      ["no setting at all", {}],
    ])("refuses %s and changes nothing", async (_label, changes) => {
      const before = await row(ACME);
      await expect(updateCompanySettings({ orgId: ACME }, changes as never)).rejects.toThrow();
      expect(await row(ACME)).toEqual(before);
    });

    it("treats a cache entry that is not valid settings as a miss, and loads from Neon", async () => {
      await env.SETTINGS.put(tenantKey(ACME, "settings"), JSON.stringify({ currency: "<script>", fiscalYearStart: 99 }));
      expect(await getCompanySettings({ orgId: ACME })).toEqual({ currency: "PKR", fiscalYearStart: 7, salesThreshold: 2500.5 });
      await env.SETTINGS.put(tenantKey(ACME, "settings"), "not json");
      expect(await getCompanySettings({ orgId: ACME })).toMatchObject({ currency: "PKR" });
    });

    it("clears only the company's own cache entry", async () => {
      // Start from empty entries, so a value left by an earlier test can't affect this one.
      await clearCompanySettingsCache({ orgId: ACME });
      await clearCompanySettingsCache({ orgId: BETA });
      await getCompanySettings({ orgId: ACME });
      await getCompanySettings({ orgId: BETA });
      await clearCompanySettingsCache({ orgId: ACME });
      expect(await kvGet(ACME)).toBeNull();
      expect(await kvGet(BETA)).not.toBeNull();
    });

    it("keeps an enterprise company's settings in its own database", async () => {
      await updateCompanySettings({ orgId: ENTERPRISE }, { currency: "GBP" });
      expect(await row(ENTERPRISE, "enterprise")).toEqual([{ currency: "GBP", fiscal_year_start: 1, sales_threshold: "0" }]);
      expect(await row(ENTERPRISE, "shared")).toEqual([]);
      expect(await getCompanySettings({ orgId: ENTERPRISE })).toMatchObject({ currency: "GBP" });
    });
  });

  describe("the settings tools", () => {
    const admin: Identity = { userId: "set-admin", orgId: BETA, role: "admin" };
    const member: Identity = { userId: "set-member", orgId: BETA, role: "member" };

    it("lets any member read the company's settings", async () => {
      const reply = await callToolAs(member, "get_company_settings", {});
      expect(reply.result?.isError).toBeUndefined();
      expect(reply.result!.structuredContent).toMatchObject({ currency: "EUR" });
    });

    it("refuses a member who tries to update, with a 403, and changes nothing", async () => {
      const before = await row(BETA);
      const reply = await callToolAs(member, "update_company_settings", { currency: "JPY" });
      expect(reply.result?.isError).toBe(true);
      expect(reply.result!.content[0]!.text).toMatch(/^403 Forbidden/);
      expect(await row(BETA)).toEqual(before);
    });

    it("lets an admin update, and the next read shows the new values", async () => {
      const reply = await callToolAs(admin, "update_company_settings", { salesThreshold: 900 });
      expect(reply.result?.isError, JSON.stringify(reply)).toBeUndefined();
      expect(reply.result!.structuredContent).toMatchObject({ currency: "EUR", salesThreshold: 900 });
      const read = await callToolAs(member, "get_company_settings", {});
      expect(read.result!.structuredContent).toMatchObject({ salesThreshold: 900 });
    });

    it("asks for at least one setting", async () => {
      const reply = await callToolAs(admin, "update_company_settings", {});
      expect(reply.result?.isError).toBe(true);
      expect(reply.result!.content[0]!.text).toMatch(/at least one setting/);
    });

    it("updates the caller's own company whatever company the arguments name", async () => {
      const acmeBefore = await row(ACME);
      await callToolAs(admin, "update_company_settings", { currency: "CHF", orgId: ACME, organizationId: ACME } as Record<string, unknown>);
      expect(await row(ACME)).toEqual(acmeBefore);
    });
  });
});
