-- Rollback test: payment_application_history must stay protected. Run against committed history rows (rollback_fixture_seeded.sql), after the
-- rollback and again after the re-apply. One DO block that always rolls back; success = message starts 'ROLLED BACK - ALL PASS'.
-- TRUNCATE is refused three ways: no privilege for anon/authenticated/service_role, and a statement-level BEFORE TRUNCATE trigger for everyone including the owner.
-- NOT covered (documented limit): a role that can ALTER/DROP the table or its triggers, or a superuser, can still remove the protection (see docs).
do $test$
declare
  results text[] := '{}'; failures text[] := '{}';
  rec record; got text; n0 bigint; h0 text; n1 bigint; h1 text; svc_update boolean; svc_delete boolean;
  upd constant text := 'update public.payment_application_history set end_reason = end_reason';
  del constant text := 'delete from public.payment_application_history';
  ins constant text := 'insert into public.payment_application_history (user_id, application_id, payment_id, invoice_id, amount_cents, application_created_at, valid_from, end_event, end_reason) values (gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), ''x'', 1, now(), now(), ''deleted'', ''x'')';
  trn constant text := 'truncate public.payment_application_history';
begin
  select count(*), coalesce(md5(string_agg(h::text, '|' order by h.id)), 'empty') into n0, h0 from public.payment_application_history h;
  if n0 = 0 then raise exception 'ROLLED BACK - FIXTURE MISSING: no history rows exist to test against'; end if;

  -- structure and privileges
  if exists (select 1 from pg_trigger t where t.tgrelid = 'public.payment_application_history'::regclass and t.tgname = 'payment_application_history_append_only' and t.tgenabled = 'O' and not t.tgisinternal)
     and exists (select 1 from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = '_tg_history_append_only' and p.prosecdef)
  then results := results || 'PASS the append-only trigger is present and enabled and its function exists'::text; else failures := failures || 'FAIL append-only trigger or function missing'::text; end if;
  if has_table_privilege('authenticated', 'public.payment_application_history', 'select')
     and not has_table_privilege('authenticated', 'public.payment_application_history', 'insert') and not has_table_privilege('authenticated', 'public.payment_application_history', 'update')
     and not has_table_privilege('authenticated', 'public.payment_application_history', 'delete') and not has_table_privilege('authenticated', 'public.payment_application_history', 'truncate')
     and not has_table_privilege('anon', 'public.payment_application_history', 'select') and not has_table_privilege('anon', 'public.payment_application_history', 'insert')
     and not has_table_privilege('anon', 'public.payment_application_history', 'update') and not has_table_privilege('anon', 'public.payment_application_history', 'delete')
     and not has_table_privilege('anon', 'public.payment_application_history', 'truncate')
     and (select relrowsecurity from pg_class where oid = 'public.payment_application_history'::regclass)
     and exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'payment_application_history' and policyname = 'payment_application_history_select_own')
  then results := results || 'PASS signed-in users can only read their own history; anonymous users have no access; row level security is on'::text; else failures := failures || 'FAIL history table access restrictions'::text; end if;
  if exists (select 1 from pg_trigger t where t.tgrelid = 'public.payment_application_history'::regclass and t.tgname = 'payment_application_history_no_truncate' and t.tgenabled = 'O' and not t.tgisinternal and (t.tgtype & 1) = 0 and (t.tgtype & 2) <> 0 and (t.tgtype & 32) <> 0)
     and exists (select 1 from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = '_tg_history_no_truncate' and p.prosecdef)
  then results := results || 'PASS the TRUNCATE guard (statement-level BEFORE TRUNCATE trigger) is present and enabled and its function exists'::text; else failures := failures || 'FAIL TRUNCATE guard trigger or function missing'::text; end if;
  if not has_table_privilege('service_role', 'public.payment_application_history', 'truncate') and not has_table_privilege('service_role', 'public.payment_application_history', 'references')
     and not has_table_privilege('service_role', 'public.payment_application_history', 'trigger')
     and not has_table_privilege('authenticated', 'public.payment_application_history', 'references') and not has_table_privilege('authenticated', 'public.payment_application_history', 'trigger')
     and not has_table_privilege('anon', 'public.payment_application_history', 'references') and not has_table_privilege('anon', 'public.payment_application_history', 'trigger')
  then results := results || 'PASS no role except the owner holds TRUNCATE, REFERENCES or TRIGGER on the history table'::text; else failures := failures || 'FAIL a non-owner role holds TRUNCATE, REFERENCES or TRIGGER'::text; end if;
  if not has_function_privilege('authenticated', 'public._tg_history_append_only()', 'execute') and not has_function_privilege('anon', 'public._tg_history_append_only()', 'execute')
     and not has_function_privilege('authenticated', 'public._tg_history_no_truncate()', 'execute') and not has_function_privilege('anon', 'public._tg_history_no_truncate()', 'execute')
  then results := results || 'PASS the guard functions are closed to signed-in and anonymous users'::text; else failures := failures || 'FAIL append-only function exposed'::text; end if;

  svc_update := has_table_privilege('service_role', 'public.payment_application_history', 'update');
  svc_delete := has_table_privilege('service_role', 'public.payment_application_history', 'delete');
  -- every attempt must be refused: by the trigger (23514) for roles that hold the privilege, by the privilege system (42501) for roles that do not
  for rec in select * from (values
      ('owner update',  'owner',         upd, array['23514']),
      ('owner delete',  'owner',         del, array['23514']),
      ('service_role update', 'service_role', upd, array[case when svc_update then '23514' else '42501' end]),
      ('service_role delete', 'service_role', del, array[case when svc_delete then '23514' else '42501' end]),
      ('owner truncate',                    'owner',         trn, array['23514']),
      ('owner truncate restart identity',   'owner',         trn || ' restart identity', array['23514']),
      ('owner truncate cascade',            'owner',         trn || ' cascade', array['23514']),
      ('service_role truncate (no privilege)', 'service_role', trn, array['42501']),
      ('authenticated insert',   'authenticated', ins, array['42501']),
      ('authenticated update',   'authenticated', upd, array['42501']),
      ('authenticated delete',   'authenticated', del, array['42501']),
      ('authenticated truncate', 'authenticated', trn, array['42501']),
      ('anon insert',   'anon', ins, array['42501']),
      ('anon update',   'anon', upd, array['42501']),
      ('anon delete',   'anon', del, array['42501']),
      ('anon truncate', 'anon', trn, array['42501'])
    ) as x(label, rl, stmt, codes) loop
    begin
      if rec.rl = 'owner' then reset role; else execute format('set local role %I', rec.rl); end if;
      execute rec.stmt;
      got := 'ok';
    exception when others then got := sqlstate;
    end;
    reset role;
    if got = any(rec.codes) then results := results || ('PASS refused: ' || rec.label || ' (' || got || ')');
    else failures := failures || ('FAIL ' || rec.label || ': got ' || got || ', expected ' || array_to_string(rec.codes, ' or ')); end if;
  end loop;

  -- Defence in depth: give service_role the privilege (a change that is rolled back with everything else in this test); the guard trigger alone must refuse it.
  begin
    execute 'grant truncate on public.payment_application_history to service_role';
    set local role service_role;
    begin execute trn; got := 'ok'; exception when others then got := sqlstate; end;
    reset role;
    if got = '23514' then results := results || 'PASS refused by the TRUNCATE guard trigger even when service_role is given the privilege (23514)'::text;
    else failures := failures || ('FAIL service_role truncate with privilege granted: got ' || got || ', expected 23514'); end if;
  exception when others then reset role; failures := failures || ('FAIL could not run the privilege-granted TRUNCATE check: ' || sqlstate || ' ' || sqlerrm);
  end;
  reset role;

  select count(*), coalesce(md5(string_agg(h::text, '|' order by h.id)), 'empty') into n1, h1 from public.payment_application_history h;
  if n1 = n0 and h1 = h0 then results := results || ('PASS after every attempt the ' || n0 || ' history rows are unchanged')::text; else failures := failures || ('FAIL history changed: ' || n0 || ' rows before, ' || n1 || ' after'); end if;

  if array_length(failures, 1) is null then raise exception 'ROLLED BACK - ALL PASS (% checks)', array_length(results, 1);
  else raise exception 'ROLLED BACK - % FAILURES (% checks passed): %', array_length(failures, 1), coalesce(array_length(results, 1), 0), array_to_string(failures, ' | '); end if;
end
$test$;
