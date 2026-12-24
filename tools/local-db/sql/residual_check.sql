-- Read-only check that the local test database holds no leftover synthetic data: every public table and auth.users must be empty.
-- (Every suite ends in a forced rollback, so after the suites nothing should remain. Sequence counters are not data and are ignored.)
-- Runs as bcb_test_owner (bypasses RLS, so it sees every row). Success = message starts 'ROLLED BACK - ALL PASS'.
do $c$
declare r record; n bigint; bad text[] := '{}'; tables int := 0;
begin
  for r in select c.relname from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p') order by c.relname loop
    tables := tables + 1;
    execute format('select count(*) from public.%I', r.relname) into n;
    if n > 0 then bad := bad || (r.relname || '=' || n); end if;
  end loop;
  select count(*) into n from auth.users;
  if n > 0 then bad := bad || ('auth.users=' || n); end if;
  if array_length(bad, 1) is null then raise exception 'ROLLED BACK - ALL PASS (% public tables and auth.users are empty)', tables;
  else raise exception 'RESIDUAL DATA FOUND: %. Run 3-Reset-Database.bat.', array_to_string(bad, ', '); end if;
end
$c$;
