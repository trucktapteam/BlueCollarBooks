-- Run once as the PostgreSQL superuser (by setup.mjs). Creates the Supabase-style application roles and ONE restricted
-- login role that owns the local test database. Idempotent. No passwords appear in this file (setup.mjs sets the test role's
-- password from a hidden prompt). Roles are cluster-wide; remove them with 4-Remove-Test-Environment.bat.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'anon')          then create role anon nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role')  then create role service_role nologin bypassrls; end if;
  if not exists (select 1 from pg_roles where rolname = 'bcb_test_owner') then create role bcb_test_owner login; end if;
end $$;

-- production attributes (verified against the production catalog on 2026-12-13)
alter role anon          nologin inherit nosuperuser nocreaterole nocreatedb nobypassrls;
alter role authenticated nologin inherit nosuperuser nocreaterole nocreatedb nobypassrls;
alter role service_role  nologin inherit nosuperuser nocreaterole nocreatedb bypassrls;
alter role anon          set statement_timeout = '3s';
alter role authenticated set statement_timeout = '8s';

-- The restricted owner of the test database. Stands in for Supabase's "postgres" role: NOT a superuser, bypasses RLS like
-- "postgres" does, owns every object, may SET ROLE to the three application roles. It cannot create roles or databases.
alter role bcb_test_owner login nosuperuser nocreaterole nocreatedb inherit bypassrls connection limit 60;
alter role bcb_test_owner set search_path = "$user", public, extensions;
grant anon, authenticated, service_role to bcb_test_owner;
-- some suites run "set local session_replication_role"; production's postgres role may, so allow exactly this one setting
grant set on parameter session_replication_role to bcb_test_owner;
