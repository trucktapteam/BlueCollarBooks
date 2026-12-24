-- Behavioural checks that the local auth shim and roles behave like Supabase for everything BCB relies on.
-- Runs as bcb_test_owner. One DO block; always rolls back. Success = message starts 'ROLLED BACK - ALL PASS'.
do $test$
declare
  a uuid := '00000000-0000-4000-8000-0000000000a1';
  b uuid := '00000000-0000-4000-8000-0000000000b1';
  n int; v uuid; msg text; r record;
  results text[] := '{}'; failures text[] := '{}';
begin
  -- identity of the connecting role: restricted, like production's postgres role (not a superuser, bypasses RLS)
  select rolsuper, rolbypassrls, rolcreaterole, rolcreatedb into r from pg_roles where rolname = current_user;
  if not r.rolsuper and r.rolbypassrls and not r.rolcreaterole and not r.rolcreatedb
  then results := results || 'PASS the test login is not a superuser, bypasses RLS, and cannot create roles or databases'::text; else failures := failures || 'FAIL test login attributes'::text; end if;

  -- auth.uid(): null without claims; reads the sub claim; also the legacy single-claim setting
  perform set_config('request.jwt.claims', '', true); perform set_config('request.jwt.claim.sub', '', true);
  if auth.uid() is null then results := results || 'PASS auth.uid() is null when nobody is signed in'::text; else failures := failures || 'FAIL auth.uid() with no claims'::text; end if;
  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated', 'email', 'a@example.invalid')::text, true);
  if auth.uid() = a and auth.role() = 'authenticated' and auth.email() = 'a@example.invalid' and (auth.jwt() ->> 'sub')::uuid = a
  then results := results || 'PASS auth.uid(), auth.role(), auth.email() and auth.jwt() read the request claims'::text; else failures := failures || 'FAIL auth claims'::text; end if;
  perform set_config('request.jwt.claims', '', true); perform set_config('request.jwt.claim.sub', b::text, true);
  if auth.uid() = b then results := results || 'PASS auth.uid() honours the legacy request.jwt.claim.sub setting'::text; else failures := failures || 'FAIL legacy claim'::text; end if;
  perform set_config('request.jwt.claim.sub', '', true);

  -- users table
  insert into auth.users (id, email, aud, role) values (a, 'a@example.invalid', 'authenticated', 'authenticated'), (b, 'b@example.invalid', 'authenticated', 'authenticated');
  begin insert into auth.users (id, email) values (a, 'dup@example.invalid'); failures := failures || 'FAIL duplicate user id accepted'::text;
  exception when unique_violation then results := results || 'PASS auth.users rejects a duplicate id'::text; end;
  begin insert into public.customers (id, user_id, name) values ('shim-x', gen_random_uuid(), 'orphan'); failures := failures || 'FAIL a row for a nonexistent user was accepted'::text;
  exception when foreign_key_violation then results := results || 'PASS foreign keys to auth.users are enforced'::text; end;

  -- RLS with real role switching, as the tests and the app do it
  insert into public.customers (id, user_id, name) values ('shim-a', a, 'A Co'), ('shim-b', b, 'B Co');

  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  set local role authenticated;
  select count(*) into n from public.customers;
  if n = 1 and exists (select 1 from public.customers where id = 'shim-a') then results := results || 'PASS a signed-in user sees only their own rows'::text; else failures := failures || ('FAIL RLS select sees ' || n); end if;
  begin insert into public.customers (id, user_id, name) values ('shim-evil', b, 'x'); failures := failures || 'FAIL a signed-in user wrote another user''s row'::text;
  exception when insufficient_privilege then results := results || 'PASS a signed-in user cannot write another user''s row'::text; end;
  begin perform 1 from auth.users limit 1; failures := failures || 'FAIL signed-in users can read auth.users'::text;
  exception when insufficient_privilege then results := results || 'PASS signed-in users cannot read auth.users'::text; end;
  select auth.uid() into v; if v = a then results := results || 'PASS auth.uid() works while running as the authenticated role'::text; else failures := failures || 'FAIL uid under role'::text; end if;
  reset role;

  perform set_config('request.jwt.claims', '', true);
  set local role anon;
  select count(*) into n from public.customers;
  if n = 0 then results := results || 'PASS anonymous sees no rows'::text; else failures := failures || ('FAIL anon sees ' || n); end if;
  begin perform 1 from public.accounts limit 1; failures := failures || 'FAIL anon can read accounts'::text;
  exception when insufficient_privilege then results := results || 'PASS anonymous has no access to ledger tables'::text; end;
  reset role;

  set local role service_role;
  select count(*) into n from public.customers where id in ('shim-a', 'shim-b');
  if n = 2 then results := results || 'PASS service_role bypasses RLS'::text; else failures := failures || ('FAIL service_role sees ' || n); end if;
  reset role;

  -- the owner can use session_replication_role (some suites do), like production's postgres role
  begin set local session_replication_role = replica; set local session_replication_role = origin; results := results || 'PASS the test login may set session_replication_role'::text;
  exception when insufficient_privilege then failures := failures || 'FAIL cannot set session_replication_role'::text; end;

  -- extensions live in the "extensions" schema like production
  if extensions.gen_random_bytes(8) is not null and extensions.uuid_generate_v4() is not null and extensions.digest('x', 'sha256') is not null
  then results := results || 'PASS pgcrypto and uuid-ossp are installed in the extensions schema'::text; else failures := failures || 'FAIL extensions'::text; end if;

  -- cannot be a real Supabase server
  if not exists (select 1 from pg_roles where rolname in ('supabase_admin', 'supabase_auth_admin', 'authenticator')) and exists (select 1 from bcb_local.marker where key = 'environment')
  then results := results || 'PASS this server has no Supabase platform roles and has the BCB environment marker'::text; else failures := failures || 'FAIL environment identity'::text; end if;

  if array_length(failures, 1) is null then raise exception 'ROLLED BACK - ALL PASS (% checks)', array_length(results, 1);
  else raise exception 'ROLLED BACK - % FAILURES: %', array_length(failures, 1), array_to_string(failures, ' | '); end if;
end
$test$;
