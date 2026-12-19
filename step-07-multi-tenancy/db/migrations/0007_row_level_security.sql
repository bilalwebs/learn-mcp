-- 0007: row-level security on every business table.
--
-- Until now, one thing kept a company's rows apart: every query had to remember
-- `WHERE org_id = $1`. A single query that forgot it would show one company another's orders.
-- From here the database enforces it too, as a second guard behind the tool code
-- (book lessons 19.8 and 19.9).
--
-- For each table:
--   * ENABLE ROW LEVEL SECURITY turns the policies on.
--   * FORCE ROW LEVEL SECURITY makes them apply to the table's owner as well, so the role
--     that runs migrations cannot skip them by accident. (A role that carries BYPASSRLS
--     still skips them, owner or not: Neon's default owner has it. That is why the connector
--     role of 0005 has NOBYPASSRLS.)
--   * One policy, for all commands and all roles (no TO clause), with
--       USING      (org_id = current_setting('app.tenant_id', true))
--       WITH CHECK (org_id = current_setting('app.tenant_id', true))
--     USING decides which rows a query may see, update or delete. WITH CHECK decides which
--     rows it may write, so a company cannot insert a row for another company, or move one
--     of its own rows to another company, either. Both use the same test.
--
-- current_setting(..., true) returns NULL (or an empty string, after a transaction that
-- set it has ended) when no company has been set, and `org_id = NULL` is never true, so a
-- query with no company sees nothing and cannot write: the policy fails closed.
-- The company is set per transaction by forTenant (src/db/tenant.ts) with
-- set_config('app.tenant_id', $1, true), so a pooled connection never keeps the last
-- call's company.
--
-- TRUNCATE is revoked from the role running this migration (the owner). Row-level security
-- does not apply to TRUNCATE: whoever holds the privilege can empty every company's rows
-- at once. The connector role was never granted it (0006).
--
-- Every business table has an org_id column, and every one is listed here, the unused
-- staging tables too, so none is left open. test/db/rls.test.ts looks for any table with an
-- org_id column that is missing from this list and fails if it finds one: a table added
-- later needs its own migration with the same four statements.
DO $$
DECLARE
  business_table text;
BEGIN
  FOREACH business_table IN ARRAY ARRAY[
    'public.customers',
    'public.categories',
    'public.products',
    'public.orders',
    'public.order_items',
    'staging.flat_sales',
    'staging.sales_1nf',
    'staging.customers_2nf',
    'staging.products_2nf',
    'staging.orders_2nf',
    'staging.order_items_2nf'
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', business_table);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', business_table);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s '
      'USING (org_id = current_setting(''app.tenant_id'', true)) '
      'WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      business_table
    );
    EXECUTE format('REVOKE TRUNCATE ON %s FROM CURRENT_USER', business_table);
  END LOOP;
END
$$;
