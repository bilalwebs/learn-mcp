-- 0006: what the connector role (0005) may do. Everything not granted here is refused.
--
-- The Worker reads and writes the five final business tables, and only reads the original
-- spreadsheet table. It gets exactly these privileges and no others:
--   * SELECT, INSERT, UPDATE and DELETE on the five final tables in public.
--   * SELECT on staging.flat_sales, which compare_designs and the describe tools read.
--   * USAGE on the staging schema, so it can reach that table. Everyone already has USAGE
--     on public.
--
-- Not granted, so the connector cannot do them:
--   * ALTER or DROP: only a table's owner can, and the owner is the migration role.
--   * TRUNCATE (and REFERENCES and TRIGGER): privileges of their own, never granted.
--   * CREATE on any schema or on the database, so it cannot add objects.
--   * The other staging tables and schema_migrations: no tool reads them.
--   * Sequences: this schema has none. Every key is supplied by the caller.
--
-- There are no default privileges on purpose: a table added later is invisible to the
-- connector until a migration grants it.
GRANT USAGE ON SCHEMA staging TO connector;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.customers,
  public.categories,
  public.products,
  public.orders,
  public.order_items
TO connector;

GRANT SELECT ON staging.flat_sales TO connector;
