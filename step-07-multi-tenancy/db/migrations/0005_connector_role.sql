-- 0005: the connector role, the database role the deployed Worker connects as.
--
-- Two roles do two jobs:
--   * the OWNER role (neondb_owner) runs these migrations and the seed script. It owns
--     the tables and can change the schema.
--   * the CONNECTOR role (this file) is what the Worker uses, through Hyperdrive. It can
--     read and write rows, but it cannot change the schema, and it has no BYPASSRLS, so
--     row-level security (a later migration) applies to it with no way around.
--
-- The role is created here, in SQL, and not in the Neon Console or API: a role made there
-- joins neon_superuser, which carries BYPASSRLS, CREATEDB and CREATEROLE. A role made with
-- SQL gets none of that. A new role is also NOSUPERUSER, NOCREATEDB, NOCREATEROLE and
-- NOREPLICATION unless told otherwise, and test/db/connector-role.test.ts proves it.
--
-- LOGIN is needed so the Worker can connect. NOBYPASSRLS is written out on purpose.
--
-- No password here: a password in a migration would be committed to git. After this runs,
-- the owner sets it by hand, in the Neon SQL Editor:
--   ALTER ROLE connector PASSWORD '<long random value>';
--
-- Postgres has no CREATE ROLE IF NOT EXISTS, and a role belongs to the whole Neon branch,
-- not to one database, so a second database on the same branch (the test runs create one
-- every time) must find the role already there.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'connector') THEN
    CREATE ROLE connector LOGIN NOBYPASSRLS;
  END IF;
END
$$;
