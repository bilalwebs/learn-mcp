import { env } from "cloudflare:workers";
import { z } from "zod";
import { forTenant, type TenantContext } from "./db/tenant";
import { tenantKey } from "./tenant-scope";

// Each company's settings (README build step 5): its currency, the month its fiscal year
// starts and its sales threshold.
//
// Neon is the source of truth (public.company_settings, migration 0009, under row-level
// security). Workers KV, through the SETTINGS binding, only caches one company's settings
// under tenantKey(orgId, "settings"), which is org:<orgId>:settings, so two companies never
// share an entry.
//
//   read:   KV -> on a miss, Neon -> put in KV -> return
//   update: Neon first -> then delete the KV entry. KV is never written with new values on
//           an update; the next read fills it from Neon.
//
// The company always comes from the caller's verified tenant context (ctx.orgId), never from
// tool input, and Neon is reached only through forTenant, which routes an enterprise company
// to its own database.

export interface CompanySettings {
  // ISO 4217 code, three uppercase letters: USD, PKR, EUR...
  currency: string;
  // 1 = January ... 12 = December.
  fiscalYearStart: number;
  salesThreshold: number;
}

// The settings of a company with no row. They match the column defaults in migration 0009.
export const DEFAULT_COMPANY_SETTINGS: Readonly<CompanySettings> = Object.freeze({
  currency: "USD",
  fiscalYearStart: 1,
  salesThreshold: 0,
});

// A cached entry may expire by itself. An update deletes it at once; the expiry only limits
// how long a stale entry could last if that delete ever failed.
const CACHE_TTL_SECONDS = 300;

// The same rules as the table's CHECK constraints, so a bad value is refused with a clear
// message before it reaches the database.
const SettingsSchema = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/, { error: "currency must be three uppercase letters, for example USD or PKR." }),
  fiscalYearStart: z
    .number()
    .int({ error: "fiscalYearStart must be a whole month number from 1 to 12." })
    .min(1, { error: "fiscalYearStart must be a month from 1 to 12." })
    .max(12, { error: "fiscalYearStart must be a month from 1 to 12." }),
  salesThreshold: z
    .number()
    .finite({ error: "salesThreshold must be a number." })
    .min(0, { error: "salesThreshold must be 0 or more." }),
});

// An update names one or more settings; the others keep their current values.
export const SettingsUpdateSchema = SettingsSchema.partial().refine((changes) => Object.keys(changes).length > 0, {
  error: "Give at least one setting to change: currency, fiscalYearStart or salesThreshold.",
});
export type CompanySettingsUpdate = z.infer<typeof SettingsUpdateSchema>;

// $1 is the company, as in every business statement. NUMERIC comes back as text from the
// driver, so it is cast to float8 for a JavaScript number.
export const READ_SETTINGS_SQL = `
  SELECT currency, fiscal_year_start, sales_threshold::float8 AS sales_threshold
  FROM public.company_settings
  WHERE org_id = $1`;

// One statement for "insert if missing, else change only the settings given". $2 to $4 are
// the new values or NULL for "keep"; $5 to $7 are the defaults, used when the row is created.
export const UPSERT_SETTINGS_SQL = `
  INSERT INTO public.company_settings (org_id, currency, fiscal_year_start, sales_threshold, updated_at)
  VALUES ($1, COALESCE($2::text, $5::text), COALESCE($3::int, $6::int), COALESCE($4::numeric, $7::numeric), now())
  ON CONFLICT (org_id) DO UPDATE SET
    currency          = COALESCE($2::text, company_settings.currency),
    fiscal_year_start = COALESCE($3::int, company_settings.fiscal_year_start),
    sales_threshold   = COALESCE($4::numeric, company_settings.sales_threshold),
    updated_at        = now()
  RETURNING currency, fiscal_year_start, sales_threshold::float8 AS sales_threshold`;

interface SettingsRow {
  currency: string;
  fiscal_year_start: number;
  sales_threshold: number;
}

function fromRow(row: SettingsRow): CompanySettings {
  return { currency: row.currency, fiscalYearStart: Number(row.fiscal_year_start), salesThreshold: Number(row.sales_threshold) };
}

function cacheKey(ctx: TenantContext): string {
  return tenantKey(ctx.orgId, "settings");
}

// The company's settings: from the KV cache if it has them, otherwise from Neon (or the
// defaults, if the company has no row), which are then cached.
export async function getCompanySettings(ctx: TenantContext): Promise<CompanySettings> {
  const key = cacheKey(ctx);
  // A cached value is checked like any other input. Anything that doesn't fit is a miss,
  // including text that isn't JSON at all (KV's "json" read would throw on that).
  const raw = await env.SETTINGS.get(key, "text");
  if (raw !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined; // not JSON: treat as a miss and reload from Neon below
    }
    const cached = SettingsSchema.safeParse(parsed);
    if (cached.success) return cached.data;
  }

  const settings = await forTenant(
    ctx,
    async (db) => {
      const result = await db.query<SettingsRow>(READ_SETTINGS_SQL, [ctx.orgId]);
      const row = result.rows[0];
      return row ? fromRow(row) : { ...DEFAULT_COMPANY_SETTINGS };
    },
    { readOnly: true },
  );
  await env.SETTINGS.put(key, JSON.stringify(settings), { expirationTtl: CACHE_TTL_SECONDS });
  return settings;
}

// Change one or more settings. Neon is written first, in one transaction; only after it has
// committed is the cache entry deleted, so the next read loads the new values from Neon.
// Returns the settings as they are now stored.
export async function updateCompanySettings(ctx: TenantContext, changes: CompanySettingsUpdate): Promise<CompanySettings> {
  const valid = SettingsUpdateSchema.parse(changes);
  const settings = await forTenant(ctx, async (db) => {
    const result = await db.query<SettingsRow>(UPSERT_SETTINGS_SQL, [
      ctx.orgId,
      valid.currency ?? null,
      valid.fiscalYearStart ?? null,
      valid.salesThreshold ?? null,
      DEFAULT_COMPANY_SETTINGS.currency,
      DEFAULT_COMPANY_SETTINGS.fiscalYearStart,
      DEFAULT_COMPANY_SETTINGS.salesThreshold,
    ]);
    const row = result.rows[0];
    if (!row) throw new Error("company settings were not saved");
    return fromRow(row);
  });
  await clearCompanySettingsCache(ctx);
  return settings;
}

// Remove the company's cached settings, so the next read comes from Neon.
export async function clearCompanySettingsCache(ctx: TenantContext): Promise<void> {
  await env.SETTINGS.delete(cacheKey(ctx));
}
