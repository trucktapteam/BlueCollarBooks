-- Stage F5 tests: function privilege allowlist. Read-only; success = message starts 'ALL PASS'.
do $test$
declare
  r record; failures text[] := '{}'; n int := 0; s text;
  low text[] := array['post_expense(text,uuid)','repost_expense(text,uuid)','post_opening_balance(uuid,bigint,date)','reverse_journal_entry(uuid,text)','reverse_active_entry(text,text,text)','sync_invoice_posting(text)','ensure_chart_of_accounts()'];
  pub text[] := array['save_expense(jsonb,uuid)','delete_expense(text)','record_transfer(date,bigint,uuid,uuid,text)','void_transfer(uuid)','record_refund(date,bigint,uuid,text,text)','void_refund(uuid)',
                      'resolve_bank_transaction(text,text,jsonb)','match_bank_transaction(text,text,text,text)','undo_bank_resolution(text)','confirm_transfer_pair(text,text,text)','set_opening_balance(uuid,bigint,date)','put_in_review(text)',
                      'record_customer_refund(uuid,text,date,bigint,uuid,text)','void_customer_refund(uuid)'];
begin
  -- 1. the seven low-level functions are not callable by signed-in or anonymous users
  foreach s in array low loop
    n := n + 1;
    if has_function_privilege('authenticated', 'public.' || s, 'execute') or has_function_privilege('anon', 'public.' || s, 'execute') then failures := failures || ('FAIL still executable: ' || s); end if;
  end loop;
  -- 2. workflow functions: signed-in yes, anonymous no
  foreach s in array pub loop
    n := n + 1;
    begin
      if not has_function_privilege('authenticated', 'public.' || s, 'execute') then failures := failures || ('FAIL authenticated cannot run ' || s); end if;
      if has_function_privilege('anon', 'public.' || s, 'execute') then failures := failures || ('FAIL anon can run ' || s); end if;
    exception when undefined_function then failures := failures || ('FAIL missing ' || s); end;
  end loop;
  -- 3. internal helpers (underscore-prefixed) and trigger functions are not exposed to API roles
  for r in select p.oid::regprocedure::text as sig from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
            where ns.nspname = 'public' and (p.proname like '\_%' or p.proname like '\_tg%')
              and (has_function_privilege('authenticated', p.oid, 'execute') or has_function_privilege('anon', p.oid, 'execute')) loop
    n := n + 1; failures := failures || ('FAIL internal helper exposed: ' || r.sig);
  end loop;
  -- 4. no function in public is executable by anon
  for r in select p.oid::regprocedure::text as sig from pg_proc p join pg_namespace ns on ns.oid = p.pronamespace
            where ns.nspname = 'public' and p.prokind = 'f' and has_function_privilege('anon', p.oid, 'execute') loop
    n := n + 1; failures := failures || ('FAIL anon can execute ' || r.sig);
  end loop;
  -- 5. server-only functions stay server-only
  foreach s in array array['apply_plaid_sync_page','audit_record','rate_limit_hit','confirm_staged_accounts','discard_pending_item'] loop
    n := n + 1;
    if exists (select 1 from pg_proc where proname = s and pronamespace = 'public'::regnamespace and (has_function_privilege('authenticated', oid, 'execute') or has_function_privilege('anon', oid, 'execute')))
    then failures := failures || ('FAIL ' || s || ' exposed to users'); end if;
  end loop;
  -- 6. every view in public runs with the CALLER's rights (CREATE OR REPLACE VIEW silently resets this option)
  for r in select c.relname from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'v'
            and not coalesce('security_invoker=true' = any(c.reloptions), false) loop
    n := n + 1; failures := failures || ('FAIL view without security_invoker: ' || r.relname);
  end loop;
  -- 7. every table in public has row level security enabled
  for r in select c.relname from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' and not c.relrowsecurity loop
    n := n + 1; failures := failures || ('FAIL table without RLS: ' || r.relname);
  end loop;
  -- 8. the audit log and rate limiter tables cannot be changed or read (limiter) by app roles
  n := n + 1;
  if has_table_privilege('authenticated', 'public.audit_log', 'insert') or has_table_privilege('authenticated', 'public.audit_log', 'update') or has_table_privilege('authenticated', 'public.audit_log', 'delete')
     or has_table_privilege('anon', 'public.audit_log', 'select') or has_table_privilege('authenticated', 'public.rate_limits', 'select') or has_table_privilege('anon', 'public.rate_limits', 'select')
     or has_table_privilege('authenticated', 'public.plaid_staged_accounts', 'select') or has_table_privilege('anon', 'public.plaid_staged_accounts', 'select')
  then failures := failures || 'FAIL audit_log / rate_limits / staging privileges too wide'; end if;
  if array_length(failures,1) is null then raise exception 'ALL PASS (% groups checked)', n;
  else raise exception '% FAILURES: %', array_length(failures,1), array_to_string(failures,' | '); end if;
end
$test$;
