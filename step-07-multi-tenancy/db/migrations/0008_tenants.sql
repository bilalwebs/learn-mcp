-- 0008: the tenants table, which tells the tenant router where each company's data lives.
--
-- Most companies share these tables and are kept apart by row-level security (the "shared"
-- tier). A company on the "enterprise" tier has its own Neon database, reached through its
-- own Hyperdrive binding; database_binding names that binding. A company with no row here is
-- on the shared tier, which is what every new company gets when it signs up.
--
-- database_binding is only a NAME. The router (src/db/router.ts) uses it only if it is also
-- in the router's own allow-list of bindings, so a value written here can never make the
-- Worker open an arbitrary connection.
--
-- The table lives in the shared database, which is the directory of companies. The same
-- migrations run on every tenant database, so a dedicated database has the table too, but
-- only the shared one is read.
CREATE TABLE public.tenants (
  org_id           TEXT      PRIMARY KEY,
  tier             TEXT      NOT NULL DEFAULT 'shared' CHECK (tier IN ('shared', 'enterprise')),
  database_binding TEXT,
  created_at       TIMESTAMP NOT NULL DEFAULT now(),
  -- A shared company has no database of its own; an enterprise company must name one.
  CONSTRAINT tenants_binding_matches_tier CHECK (
    (tier = 'shared' AND database_binding IS NULL)
    -- IS NOT NULL is needed: NULL ~ '...' is NULL, and a CHECK lets NULL through.
    OR (tier = 'enterprise' AND database_binding IS NOT NULL AND database_binding ~ '^HYPERDRIVE_[A-Z0-9_]+$')
  )
);

-- The same four statements as every other table with an org_id (see 0007): a company sees
-- and writes only its own row, the policy fails closed with no company set, it applies to
-- the owner as well, and nobody may TRUNCATE.
ALTER TABLE public.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.tenants
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON public.tenants FROM CURRENT_USER;

-- The Worker only reads its own company's tier. Tiers are assigned by the owner, never by a tool.
GRANT SELECT ON public.tenants TO connector;
