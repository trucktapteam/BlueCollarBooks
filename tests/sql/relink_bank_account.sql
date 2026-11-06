-- Stage G6 tests: reconnecting a bank keeps ONE accounting history (explicit relink; never silent; never merges two histories).
-- One DO block, always rolls back. Success = message starts 'ROLLED BACK - ALL PASS'.
do $test$
declare
  a uuid := '00000000-0000-4000-8000-0000000000aa';
  b uuid := '00000000-0000-4000-8000-0000000000bb';
  old_chk uuid; old_card uuid; fresh_chk uuid; fresh_card uuid; sys uuid; bal_before bigint; n int; cand record;
  results text[] := '{}'; failures text[] := '{}';
begin
  insert into auth.users (id,email,aud,role) values (a,'ta@example.invalid','authenticated','authenticated'),(b,'tb@example.invalid','authenticated','authenticated');
  insert into plaid_items (id,user_id,item_id,access_token) values ('pi-a',a,'item-a','x');
  insert into bank_accounts (id,user_id,name,last4,balance,last_updated,subtype,plaid_item_id,plaid_account_id) values
    ('bk-old',a,'Checking','1111',0,'x',null,'item-a','pa-old'),
    ('bk-card',a,'Visa','3333',0,'x','credit card','item-a','pa-card');
  insert into expense_categories (user_id,name) values (a,'Fuel');
  perform seed_chart_of_accounts(a); perform seed_chart_of_accounts(b);
  select id into old_chk from accounts where bank_account_id = 'bk-old';
  select id into old_card from accounts where bank_account_id = 'bk-card';
  select id into sys from accounts where user_id = a and system_key = 'accounts_receivable';

  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  set local role authenticated;
  perform set_opening_balance(old_chk, 50000, '2026-05-31');
  perform set_opening_balance(old_card, 1000, '2026-05-31');
  perform save_expense(jsonb_build_object('id','x1','date','2026-06-05','vendor','Loves','category','Fuel','amount',8000,'notes',null), old_chk);
  select balance_cents into bal_before from account_balances where account_id = old_chk;
  reset role;

  -- DISCONNECT: the bank rows go away; the books accounts (and their history) stay, unlinked
  delete from bank_accounts where id in ('bk-old','bk-card');
  if (select bank_account_id is null from accounts where id = old_chk) and (select count(*) from journal_lines where account_id = old_chk) > 0
  then results := results || 'PASS disconnecting keeps the books account and its history, just unlinked'::text; else failures := failures || 'FAIL disconnect'::text; end if;

  -- RECONNECT: new ids, new empty books accounts appear
  insert into bank_accounts (id,user_id,name,last4,balance,last_updated,subtype,plaid_item_id,plaid_account_id) values
    ('bk-new',a,'Checking','1111',0,'x',null,'item-a','pa-new'),
    ('bk-newcard',a,'Visa','3333',0,'x','credit card','item-a','pa-newcard');
  perform seed_chart_of_accounts(a);
  select id into fresh_chk from accounts where bank_account_id = 'bk-new';
  select id into fresh_card from accounts where bank_account_id = 'bk-newcard';
  if fresh_chk is not null and fresh_chk <> old_chk then results := results || 'PASS without relinking, a reconnect really does create a second account (the problem being solved)'::text; else failures := failures || 'FAIL setup reconnect'::text; end if;

  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  set local role authenticated;

  select * into cand from relink_candidates() where bank_account_id = 'bk-new';
  if cand.candidate_account_id = old_chk and cand.name_matches_last4
  then results := results || 'PASS the earlier account is offered for the new connection (same type, name matches the last 4)'::text; else failures := failures || ('FAIL candidates ' || coalesce(cand.candidate_name,'none')); end if;
  if not exists (select 1 from relink_candidates() where bank_account_id = 'bk-new' and candidate_account_id = old_card)
  then results := results || 'PASS a card is never offered for a bank account'::text; else failures := failures || 'FAIL type offered'::text; end if;

  -- refusals first
  begin perform relink_bank_account('bk-new', old_card); failures := failures || 'FAIL card to bank'::text;
  exception when others then if sqlstate = '23514' then results := results || 'PASS a card cannot be relinked to a bank account'::text; else failures := failures || ('FAIL type ' || sqlstate); end if; end;
  begin perform relink_bank_account('bk-new', sys); failures := failures || 'FAIL system acct'::text;
  exception when others then if sqlstate = '23514' then results := results || 'PASS built-in accounts cannot be relinked'::text; else failures := failures || ('FAIL system ' || sqlstate); end if; end;
  begin perform relink_bank_account('bk-new', fresh_chk); failures := failures || 'FAIL self'::text;
  exception when others then if sqlstate in ('23514','22023') then results := results || 'PASS the new account cannot be linked to itself'::text; else failures := failures || ('FAIL self ' || sqlstate); end if; end;
  begin perform relink_bank_account('nope', old_chk); failures := failures || 'FAIL unknown bank'::text;
  exception when others then if sqlstate = 'P0002' then results := results || 'PASS an unknown bank account is refused'::text; else failures := failures || ('FAIL unknown ' || sqlstate); end if; end;

  -- the real thing
  if relink_bank_account('bk-new', old_chk) = old_chk and (select bank_account_id from accounts where id = old_chk) = 'bk-new'
  then results := results || 'PASS the earlier account is re-attached to the new connection'::text; else failures := failures || 'FAIL relink'::text; end if;
  if not exists (select 1 from accounts where id = fresh_chk) and (select count(*) from accounts where bank_account_id = 'bk-new') = 1
  then results := results || 'PASS the empty duplicate account is gone: one account for one real account'::text; else failures := failures || 'FAIL duplicate remains'::text; end if;
  if (select balance_cents from account_balances where account_id = old_chk) = bal_before
  then results := results || 'PASS the balance and history are exactly what they were (nothing rewritten)'::text; else failures := failures || 'FAIL history changed'::text; end if;
  if exists (select 1 from audit_log where action = 'accounts.relink' and entity_id = old_chk::text and actor_id = a)
  then results := results || 'PASS the relink is audited'::text; else failures := failures || 'FAIL audit relink'::text; end if;

  -- new bank rows now belong to the old, continuous account
  reset role;
  insert into plaid_transactions (id,user_id,plaid_item_id,plaid_account_id,date,name,amount,pending) values ('t1',a,'item-a','pa-new','2026-06-05','Loves',8000,false);
  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  set local role authenticated;
  if (select account_id from bank_feed where id = 't1') = old_chk
  then results := results || 'PASS bank transactions from the new connection land on the continuous account'::text; else failures := failures || 'FAIL feed account'::text; end if;
  -- overlap with what was already recorded before the disconnect is caught by the match-first rule
  if exists (select 1 from bank_match_candidates('t1') where target_id = 'x1')
  then results := results || 'PASS an overlapping, already-recorded expense is offered as a match'::text; else failures := failures || 'FAIL overlap candidate'::text; end if;
  begin perform resolve_bank_transaction('t1', 'expense', '{"category":"Fuel"}'); failures := failures || 'FAIL double record'::text;
  exception when others then if sqlstate = 'BC001' then results := results || 'PASS recording it again as new is refused (no double count)'::text; else failures := failures || ('FAIL double ' || sqlstate); end if; end;
  perform match_bank_transaction('t1', 'expense', 'x1');
  if (select state from bank_feed where id = 't1') = 'recorded' and (select count(*) from expenses) = 1
  then results := results || 'PASS matching links it to the existing expense and adds nothing'::text; else failures := failures || 'FAIL match overlap'::text; end if;

  -- a card relinks the same way, to a card
  begin perform relink_bank_account('bk-newcard', old_card);
    if (select bank_account_id from accounts where id = old_card) = 'bk-newcard' and not exists (select 1 from accounts where id = fresh_card)
    then results := results || 'PASS the card is relinked the same way (card to card)'::text; else failures := failures || 'FAIL card relink result'::text; end if;
  exception when others then failures := failures || ('FAIL card relink ' || sqlstate || ' ' || sqlerrm); end;

  -- once the new connection has its own entries two histories exist: refuse instead of merging
  reset role;
  insert into bank_accounts (id,user_id,name,last4,balance,last_updated,subtype,plaid_item_id,plaid_account_id) values ('bk-other',a,'Savings','2222',0,'x',null,'item-a','pa-other');
  perform seed_chart_of_accounts(a);
  delete from bank_accounts where id = 'bk-new';   -- disconnect again: old_chk is unlinked (with history) once more
  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  set local role authenticated;
  perform set_opening_balance((select id from accounts where bank_account_id = 'bk-other'), 100, '2026-06-01');
  begin perform relink_bank_account('bk-other', old_chk);
    failures := failures || 'FAIL merged two histories'::text;
  exception when others then if sqlstate = '23514' then results := results || 'PASS a new connection that already has entries is refused, never merged'::text; else failures := failures || ('FAIL has entries ' || sqlstate); end if; end;
  if not exists (select 1 from relink_candidates() where bank_account_id = 'bk-other')
  then results := results || 'PASS a connection that already has entries is not offered any candidates'::text; else failures := failures || 'FAIL candidates with entries'::text; end if;

  reset role;
  -- tenant isolation + anon
  perform set_config('request.jwt.claims', json_build_object('sub', b, 'role', 'authenticated')::text, true);
  set local role authenticated;
  begin perform relink_bank_account('bk-new', old_chk); failures := failures || 'FAIL B relinked A'::text;
  exception when others then if sqlstate = 'P0002' then results := results || 'PASS B cannot relink A''s accounts'::text; else failures := failures || ('FAIL B ' || sqlstate); end if; end;
  if (select count(*) from relink_candidates()) = 0 then results := results || 'PASS B sees no candidates from A'::text; else failures := failures || 'FAIL B candidates'::text; end if;
  reset role;
  perform set_config('request.jwt.claims', '{"role":"anon"}', true);
  set local role anon;
  begin perform relink_candidates(); failures := failures || 'FAIL anon candidates'::text;
  exception when insufficient_privilege then results := results || 'PASS anon cannot call the relink functions'::text; end;
  reset role;

  if array_length(failures,1) is null then
    raise exception 'ROLLED BACK - ALL PASS (% checks)', array_length(results,1);
  else
    raise exception 'ROLLED BACK - % FAILURES: %', array_length(failures,1), array_to_string(failures,' | ');
  end if;
end
$test$;
