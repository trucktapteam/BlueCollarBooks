-- Rollback test: ordinary protection of system accounts must be intact (after a rollback and after a re-application), and the guard must be the baseline guard.
-- Creates its own synthetic user and seeds it, tries every forbidden change, and ALWAYS rolls back. Success = message starts 'ROLLED BACK - ALL PASS'.
-- The baseline guard is identified by the md5 of its source (accounts_guard() in db/baseline/reconstructed_2026-12-13/040_functions.sql).
do $test$
declare
  results text[] := '{}'; failures text[] := '{}';
  u constant uuid := '00000000-0000-4000-8000-0000000000e9';
  rec record; got text; n int; sysn int; src text;
begin
  -- the committed guard is the baseline one, and no rollback exception survives
  select p.prosrc into src from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = 'accounts_guard' and pg_get_function_identity_arguments(p.oid) = '';
  if src is not null and md5(replace(src, E'\r', '')) = '562d28a0fbbc19d2cfae70a5df9f4055'
  then results := results || 'PASS accounts_guard() source is the baseline definition'::text; else failures := failures || 'FAIL accounts_guard() is not the baseline definition'::text; end if;
  if exists (select 1 from pg_proc p where p.proname = 'accounts_guard' and p.pronamespace = 'public'::regnamespace and not p.prosecdef and p.proconfig::text ~ 'search_path=public, pg_temp'
             and not has_function_privilege('anon', p.oid, 'execute') and not has_function_privilege('authenticated', p.oid, 'execute') and has_function_privilege('service_role', p.oid, 'execute'))
  then results := results || 'PASS accounts_guard() security attributes, settings and privileges are the baseline ones (invoker, fixed search_path, no anon/authenticated, service_role execute)'::text; else failures := failures || 'FAIL accounts_guard() attributes or privileges differ from the baseline'::text; end if;
  if exists (select 1 from pg_trigger t where t.tgrelid = 'public.accounts'::regclass and t.tgname = 'accounts_guard_trg' and t.tgenabled = 'O' and not t.tgisinternal)
  then results := results || 'PASS the accounts_guard_trg trigger is present and enabled'::text; else failures := failures || 'FAIL accounts_guard_trg missing or disabled'::text; end if;
  if coalesce(current_setting('bcb.phase1_rollback', true), '') in ('', 'off')
  then results := results || 'PASS the rollback flag is not set in this session'::text; else failures := failures || 'FAIL the rollback flag is set'::text; end if;

  -- a seeded synthetic user
  insert into auth.users (id, email, aud, role) values (u, 'account-guard@example.invalid', 'authenticated', 'authenticated');
  perform seed_chart_of_accounts(u);
  select count(*) into sysn from accounts where user_id = u and system_key is not null;
  if sysn >= 9 then results := results || ('PASS the synthetic user has ' || sysn || ' system accounts to test against')::text; else failures := failures || ('FAIL only ' || sysn || ' system accounts seeded'); end if;

  -- every system account refuses deletion (23514), with and without the rollback flag set (the flag alone must do nothing)
  for rec in select id, name, system_key from accounts where user_id = u and system_key is not null order by system_key loop
    foreach got in array array['unset', 'on'] loop
      declare r text;
      begin
        if got = 'on' then perform set_config('bcb.phase1_rollback', 'on', true); else perform set_config('bcb.phase1_rollback', 'off', true); end if;
        begin delete from accounts where id = rec.id; r := 'ok'; exception when others then r := sqlstate; end;
        perform set_config('bcb.phase1_rollback', 'off', true);
        if r = '23514' then results := results || ('PASS delete of system account ' || rec.system_key || ' refused (flag ' || got || ')')::text;
        else failures := failures || ('FAIL delete of system account ' || rec.system_key || ' (flag ' || got || '): got ' || r); end if;
      end;
    end loop;
  end loop;
  select count(*) into n from accounts where user_id = u and system_key is not null;
  if n = sysn then results := results || 'PASS all system accounts are still there after the attempts'::text; else failures := failures || ('FAIL system accounts changed: ' || sysn || ' before, ' || n || ' after'); end if;

  -- rename, retype, re-key and move of a system account stay refused
  for rec in select * from (values
      ('rename',  $q$update accounts set name = name || ' x' where user_id = '00000000-0000-4000-8000-0000000000e9' and system_key = 'income'$q$),
      ('retype',  $q$update accounts set type = 'expense' where user_id = '00000000-0000-4000-8000-0000000000e9' and system_key = 'income'$q$),
      ('re-key',  $q$update accounts set system_key = 'other_key' where user_id = '00000000-0000-4000-8000-0000000000e9' and system_key = 'income'$q$),
      ('delete by name', $q$delete from accounts where user_id = '00000000-0000-4000-8000-0000000000e9' and name = 'Income'$q$)
    ) as x(label, stmt) loop
    begin execute rec.stmt; got := 'ok'; exception when others then got := sqlstate; end;
    if got = '23514' then results := results || ('PASS ' || rec.label || ' of a system account refused')::text; else failures := failures || ('FAIL ' || rec.label || ' of a system account: got ' || got); end if;
  end loop;

  if array_length(failures, 1) is null then raise exception 'ROLLED BACK - ALL PASS (% checks)', array_length(results, 1);
  else raise exception 'ROLLED BACK - % FAILURES (% checks passed): %', array_length(failures, 1), coalesce(array_length(results, 1), 0), array_to_string(failures, ' | '); end if;
end
$test$;
