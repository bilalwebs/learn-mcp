-- 0009: each company's own settings (README build step 5).
--
-- One row per company: its currency, the month its fiscal year starts and its sales
-- threshold. A company with no row uses the defaults below. Neon is the source of truth;
-- the Worker caches a company's row in Workers KV under org:<orgId>:settings and clears
-- that entry when the settings change.
--
-- The same migrations run on every tenant database (npm run db:migrate:all), so an
-- enterprise company's settings live in its own database, next to its own data.
CREATE TABLE public.company_settings (
  org_id            TEXT        PRIMARY KEY,
  -- An ISO 4217 code such as USD, PKR or EUR.
  currency          TEXT        NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  -- 1 = January ... 12 = December.
  fiscal_year_start INTEGER     NOT NULL DEFAULT 1 CHECK (fiscal_year_start BETWEEN 1 AND 12),
  sales_threshold   NUMERIC     NOT NULL DEFAULT 0 CHECK (sales_threshold >= 0),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The same four statements as every other table with an org_id (see 0007 and 0008): a
-- company sees and writes only its own row, the policy fails closed with no company set,
-- it applies to the owner as well, and nobody may TRUNCATE.
ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.company_settings
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON public.company_settings FROM CURRENT_USER;

-- The Worker reads and saves its own company's settings. No DELETE: a company's settings
-- are reset by writing the defaults, never removed by a tool.
GRANT SELECT, INSERT, UPDATE ON public.company_settings TO connector;
