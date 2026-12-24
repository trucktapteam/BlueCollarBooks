-- Run as the PostgreSQL superuser INSIDE the new bcb_local_test database (by setup.mjs), before the baseline is loaded.
-- Only things that need superuser live here: connection rules, extensions, the schemas that stand in for Supabase's, the marker.

revoke connect on database bcb_local_test from public;
grant connect on database bcb_local_test to bcb_test_owner;

create schema extensions authorization bcb_test_owner;
grant usage on schema extensions to anon, authenticated, service_role;
create extension if not exists pgcrypto with schema extensions;
create extension if not exists "uuid-ossp" with schema extensions;

create schema auth authorization bcb_test_owner;
grant usage on schema auth to anon, authenticated, service_role;

-- Environment marker: every destructive or test action refuses to run unless this is present with this exact value.
create schema bcb_local authorization bcb_test_owner;
create table bcb_local.marker (key text primary key, value text not null);
insert into bcb_local.marker values
  ('environment', 'bcb-local-test-v1'),
  ('purpose', 'Local test database. Synthetic data only. Never connect production credentials to it.'),
  ('created_at', now()::text);
alter table bcb_local.marker owner to bcb_test_owner;
comment on database bcb_local_test is 'BCB local test environment (bcb-local-test-v1). Synthetic data only.';
