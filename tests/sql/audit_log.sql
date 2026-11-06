-- Stage G1 tests: audit log (who did what, when; no secrets, no values; append-only; tenant-isolated).
-- One DO block, always rolls back. Success = message starts 'ROLLED BACK - ALL PASS'.
do $test$
declare
  a uuid := '00000000-0000-4000-8000-0000000000aa';
  b uuid := '00000000-0000-4000-8000-0000000000bb';
  chk uuid; sav uuid; tid uuid; n int; n0 int; t text;
  results text[] := '{}'; failures text[] := '{}';
begin
  insert into auth.users (id,email,aud,role) values (a,'ta@example.invalid','authenticated','authenticated'),(b,'tb@example.invalid','authenticated','authenticated');
  insert into plaid_items (id,user_id,item_id,access_token) values ('pi-a',a,'item-a','SECRET-TOKEN-123');
  insert into bank_accounts (id,user_id,name,last4,balance,last_updated,subtype,plaid_item_id,plaid_account_id) values
    ('bk1',a,'Checking','1111',0,'x',null,'item-a','pa1'),('bk2',a,'Savings','2222',0,'x',null,null,null);
  perform seed_chart_of_accounts(a); perform seed_chart_of_accounts(b);
  select id into chk from accounts where bank_account_id='bk1'; select id into sav from accounts where bank_account_id='bk2';

  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  set local role authenticated;
  tid := record_transfer('2026-06-01', 12345, chk, sav, 'note-should-not-leak');
  if exists (select 1 from audit_log where action = 'transfers.insert' and entity_id = tid::text and actor_id = a and user_id = a)
  then results := results || 'PASS recording a transfer writes an audit row with who (actor) and what (row id)'::text; else failures := failures || 'FAIL transfer insert audit'::text; end if;
  if exists (select 1 from audit_log where action = 'journal_entries.insert' and user_id = a)
  then results := results || 'PASS the ledger entry it posted is audited too'::text; else failures := failures || 'FAIL journal audit'::text; end if;

  perform update_transfer(tid, '2026-06-01', 99999, chk, sav, 'changed-note');
  select string_agg(details::text, ' ') into t from audit_log where entity_type = 'transfers' and entity_id = tid::text;
  if t like '%changed%' and t not like '%99999%' and t not like '%12345%' and t not like '%changed-note%' and t not like '%should-not-leak%'
  then results := results || 'PASS an update records which fields changed, never their values'::text; else failures := failures || ('FAIL update details ' || coalesce(t,'null')); end if;

  if (select count(*) from audit_log where occurred_at > now() - interval '1 minute' and user_id = a) > 0 and (select min(occurred_at) from audit_log where user_id = a) is not null
  then results := results || 'PASS every row carries a timestamp'::text; else failures := failures || 'FAIL timestamps'::text; end if;

  if not exists (select 1 from audit_log where details::text ilike '%SECRET-TOKEN%' or entity_type in ('plaid_items'))
  then results := results || 'PASS Plaid tokens and connection rows never appear in the audit log'::text; else failures := failures || 'FAIL secrets in audit'::text; end if;

  select count(*) into n0 from audit_log;
  begin insert into audit_log (user_id, action, entity_type) values (a,'x','y'); failures := failures || 'FAIL user inserted audit row'::text;
  exception when insufficient_privilege then results := results || 'PASS users cannot write audit rows directly'::text; end;
  begin update audit_log set action = 'tampered'; failures := failures || 'FAIL user updated audit'::text;
  exception when insufficient_privilege then results := results || 'PASS users cannot edit audit rows'::text; end;
  begin delete from audit_log; failures := failures || 'FAIL user deleted audit'::text;
  exception when insufficient_privilege then results := results || 'PASS users cannot delete audit rows'::text; end;
  begin perform audit_record(a,'x','y','z','{}'::jsonb); failures := failures || 'FAIL user called audit_record'::text;
  exception when insufficient_privilege then results := results || 'PASS users cannot call the audit writer'::text; end;

  perform set_config('request.jwt.claims', json_build_object('sub', b, 'role', 'authenticated')::text, true);
  if (select count(*) from audit_log) = 0 then results := results || 'PASS B cannot see A''s audit log'::text; else failures := failures || 'FAIL B reads A audit'::text; end if;
  perform set_config('request.jwt.claims', '{"role":"anon"}', true);
  set local role anon;
  begin perform 1 from audit_log; failures := failures || 'FAIL anon read audit'::text;
  exception when insufficient_privilege then results := results || 'PASS anon cannot read the audit log'::text; end;
  reset role;

  -- even a privileged role cannot rewrite history
  begin update audit_log set action = 'tampered' where user_id = a; failures := failures || 'FAIL privileged update'::text;
  exception when insufficient_privilege then results := results || 'PASS even the table owner cannot rewrite audit history (trigger)'::text; end;
  begin delete from audit_log where user_id = a; failures := failures || 'FAIL privileged delete'::text;
  exception when insufficient_privilege then results := results || 'PASS even the table owner cannot delete audit history (trigger)'::text; end;

  -- server-side event writer works for the service role / definer path
  perform audit_record(a, 'bank.disconnect', 'plaid_items', 'item-a', '{"accounts":2}'::jsonb);
  if exists (select 1 from audit_log where action = 'bank.disconnect' and user_id = a and actor_id is null and details = '{"accounts":2}'::jsonb)
  then results := results || 'PASS server events can be recorded (no actor = server)'::text; else failures := failures || 'FAIL audit_record'::text; end if;
  begin perform audit_record(a, 'x', 'y', 'z', ('{"k":"' || repeat('x', 3000) || '"}')::jsonb); failures := failures || 'FAIL oversized details'::text;
  exception when check_violation then results := results || 'PASS oversized detail payloads are refused'::text; end;

  if array_length(failures,1) is null then
    raise exception 'ROLLED BACK - ALL PASS (% checks)', array_length(results,1);
  else
    raise exception 'ROLLED BACK - % FAILURES: %', array_length(failures,1), array_to_string(failures,' | ');
  end if;
end
$test$;
