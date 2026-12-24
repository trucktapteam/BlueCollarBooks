-- Interest income tests: "Bank interest earned" posts Dr bank/savings / Cr Interest Income, creates no invoice/payment/owner row,
-- shows in dashboard + profit (cash and accrual), is duplicate-safe, undoable, reconciled, tenant-isolated.
-- One DO block, always rolls back. Success = message starts 'ROLLED BACK - ALL PASS'.
do $test$
declare
  a uuid := '00000000-0000-4000-8000-0000000000aa';
  b uuid := '00000000-0000-4000-8000-0000000000bb';
  chk uuid; sav uuid; card uuid; ii uuid; inc uuid; mid uuid; iid uuid; b_sav uuid;
  v bigint; v2 bigint; n_pay int; n_own int; n_inv int; n_je int; r record; t record; ent uuid;
  results text[] := '{}'; failures text[] := '{}';
begin
  insert into auth.users (id,email,aud,role) values (a,'ta@example.invalid','authenticated','authenticated'),(b,'tb@example.invalid','authenticated','authenticated');
  insert into plaid_items (id,user_id,item_id,access_token) values ('pi-a',a,'item-a','x'),('pi-b',b,'item-b','x');
  insert into bank_accounts (id,user_id,name,last4,balance,last_updated,subtype,plaid_item_id,plaid_account_id) values
    ('bk1',a,'Checking','1111',0,'x',null,'item-a','pa1'),('bk2',a,'Savings','2222',10622,'x',null,'item-a','pa2'),
    ('bk3',a,'Visa','3333',0,'x','credit card','item-a','pa3'),('bkb',b,'B Savings','9999',0,'x',null,'item-b','pab');
  perform seed_chart_of_accounts(a); perform seed_chart_of_accounts(b);
  select id into chk from accounts where bank_account_id='bk1'; select id into sav from accounts where bank_account_id='bk2';
  select id into card from accounts where bank_account_id='bk3'; select id into b_sav from accounts where bank_account_id='bkb';
  select id into ii from accounts where user_id=a and system_key='interest_income';
  select id into inc from accounts where user_id=a and system_key='income';
  insert into plaid_transactions (id,user_id,plaid_item_id,plaid_account_id,date,name,amount,pending) values
    ('i1',a,'item-a','pa2','2026-06-05','INTRST PYMNT',-422,false),
    ('i2',a,'item-a','pa2','2026-06-20','INTRST PYMNT',-300,false),
    ('iout',a,'item-a','pa2','2026-06-21','WITHDRAWAL',100,false),
    ('icard',a,'item-a','pa3','2026-06-22','CARD CREDIT',-100,false),
    ('ichk',a,'item-a','pa1','2026-06-23','CHK INTEREST',-50,false),
    ('ib1',b,'item-b','pab','2026-06-05','B INTEREST',-999,false);
  execute 'create function pg_temp.bal(p uuid) returns bigint language sql as $f$ select coalesce((select balance_cents from account_balances where account_id = p), 0) $f$';

  -- the system account exists, is income, and its name is reserved
  if ii is not null and (select type from accounts where id = ii) = 'income' and (select count(*) from accounts where user_id = a and lower(name) = 'interest income') = 1
     and _category_name_reserved(a, 'Interest Income')
  then results := results || 'PASS Interest Income system account exists once, is income type, name reserved'::text; else failures := failures || 'FAIL interest account'::text; end if;

  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  set local role authenticated;
  perform set_opening_balance(sav, 10000, '2026-06-01');
  select count(*) into n_pay from payments; select count(*) into n_own from owner_transactions; select count(*) into n_inv from invoices;
  select count(*) into n_je from journal_entries;

  -- baseline dashboard: nothing
  select * into r from dashboard_summary('2026-06-30', '2026-06-01', '2026-06-30');
  if r.money_in_cents = 0 and r.profit_cents = 0 then results := results || 'PASS baseline money in / profit are 0'::text; else failures := failures || 'FAIL baseline'::text; end if;

  -- ---- record the interest ----
  mid := resolve_bank_transaction('i1', 'interest', '{}');
  select id into ent from journal_entries where source_type = 'interest' and reverses_entry_id is null;
  if mid is not null
     and pg_temp.bal(sav) = 10422 and pg_temp.bal(ii) = 422
     and (select count(*) from journal_lines where entry_id = ent) = 2
     and (select debit_cents from journal_lines where entry_id = ent and account_id = sav) = 422
     and (select credit_cents from journal_lines where entry_id = ent and account_id = ii) = 422
  then results := results || 'PASS interest posts Dr Savings 422 / Cr Interest Income 422'::text; else failures := failures || ('FAIL posting ' || pg_temp.bal(sav) || '/' || pg_temp.bal(ii)); end if;

  if (select count(*) from payments) = n_pay and (select count(*) from owner_transactions) = n_own and (select count(*) from invoices) = n_inv
     and (select count(*) from journal_entries) = n_je + 1
  then results := results || 'PASS no invoice, customer payment, or owner row was created; exactly one journal entry'::text; else failures := failures || ('FAIL side effects ' || (select count(*) from journal_entries) || '/' || n_je); end if;

  -- ---- dashboard ----
  select * into r from dashboard_summary('2026-06-30', '2026-06-01', '2026-06-30');
  if r.money_in_cents = 422 and r.money_out_cents = 0 and r.profit_cents = 422 and r.cash_available_cents = 10422
  then results := results || 'PASS dashboard: money in 422, profit 422, cash 10422 (no double count)'::text; else failures := failures || ('FAIL dashboard ' || r.money_in_cents || '/' || r.profit_cents || '/' || r.cash_available_cents); end if;
  select * into r from dashboard_summary('2026-07-31', '2026-07-01', '2026-07-31');
  if r.money_in_cents = 0 and r.profit_cents = 0 then results := results || 'PASS dashboard other month unaffected'::text; else failures := failures || 'FAIL dashboard other month'::text; end if;

  -- ---- reports: cash and accrual both show it once, on its own line ----
  select coalesce(sum(amount_cents),0) into v from report_profit_and_loss('2026-06-01','2026-06-30','cash') where section = 'income';
  select coalesce(sum(amount_cents),0) into v2 from report_profit_and_loss('2026-06-01','2026-06-30','accrual') where section = 'income';
  if v = 422 and v2 = 422
     and (select count(*) from report_profit_and_loss('2026-06-01','2026-06-30','cash') where section = 'income' and name = 'Interest Income' and amount_cents = 422) = 1
     and (select count(*) from report_profit_and_loss('2026-06-01','2026-06-30','accrual') where section = 'income' and name = 'Interest Income' and amount_cents = 422) = 1
     and not exists (select 1 from report_profit_and_loss('2026-06-01','2026-06-30','cash') where section = 'income' and name = 'Income')
  then results := results || 'PASS cash and accrual P&L each show Interest Income 422 once, separate from customer income'::text; else failures := failures || ('FAIL P&L ' || v || '/' || v2); end if;

  -- ---- no double counting with a customer payment and an unpaid invoice ----
  reset role;
  insert into customers (id,user_id,name) values ('c1',a,'ACME');
  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  set local role authenticated;
  begin
    perform record_payment('c1', '2026-06-10', 1000, chk, '[]'::jsonb, 'other', null, null);
    select * into r from dashboard_summary('2026-06-30', '2026-06-01', '2026-06-30');
    select coalesce(sum(amount_cents),0) into v from report_profit_and_loss('2026-06-01','2026-06-30','cash') where section in ('income','unapplied');
    -- unapplied payment is not in payment_applications, so money in stays at interest only; cash report shows it in its own 'unapplied' section
    if r.money_in_cents = 422 and v = 422 + 1000
    then results := results || 'PASS unapplied customer payment stays separate; interest not double counted'::text; else failures := failures || ('FAIL payment mix ' || r.money_in_cents || '/' || v); end if;
  exception when others then failures := failures || ('FAIL payment mix error ' || sqlerrm); end;

  -- ---- duplicates ----
  for t in select * from (values
    ('plain duplicate',       'select resolve_bank_transaction(''i1'', ''interest'', ''{}'')'),
    ('confirmed duplicate',   'select resolve_bank_transaction(''i1'', ''interest'', ''{"confirm_new":true}'')'),
    ('reclassified duplicate','select resolve_bank_transaction(''i1'', ''owner_contribution'', ''{"confirm_new":true}'')')
  ) as x(label, s) loop
    begin execute t.s; failures := failures || ('FAIL accepted: ' || t.label);
    exception when others then if sqlstate = '23505' then results := results || ('PASS rejected: ' || t.label); else failures := failures || ('FAIL ' || t.label || ' -> ' || sqlstate || ' ' || sqlerrm); end if; end;
  end loop;
  if (select count(*) from bank_interest) = 1 and pg_temp.bal(sav) = 10422 then results := results || 'PASS recorded exactly once'::text; else failures := failures || 'FAIL once only'::text; end if;

  -- ---- wrong direction / wrong account type ----
  for t in select * from (values
    ('money out as interest', '23514', 'select resolve_bank_transaction(''iout'', ''interest'', ''{"confirm_new":true}'')'),
    ('interest into a credit card', '23514', 'select resolve_bank_transaction(''icard'', ''interest'', ''{"confirm_new":true}'')'),
    ('unknown kind spelled differently', '22023', 'select resolve_bank_transaction(''i2'', ''interests'', ''{}'')'),
    ('direct insert into bank_interest', '42501', 'insert into bank_interest (user_id, interest_date, amount_cents, account_id, income_account_id) values (auth.uid(), ''2026-06-01'', 1, auth.uid(), auth.uid())'),
    ('direct update of bank_interest', '42501', 'update bank_interest set amount_cents = 1'),
    ('direct delete of bank_interest', '42501', 'delete from bank_interest'),
    ('call internal writer', '42501', 'select _write_interest(auth.uid(), null, ''2026-06-01'', 1, auth.uid(), null)'),
    ('call internal voider', '42501', 'select _void_interest(auth.uid(), auth.uid())')
  ) as x(label, code, s) loop
    begin execute t.s; failures := failures || ('FAIL accepted: ' || t.label);
    exception when others then if sqlstate = t.code then results := results || ('PASS rejected: ' || t.label); else failures := failures || ('FAIL ' || t.label || ' -> ' || sqlstate || ' ' || sqlerrm); end if; end;
  end loop;

  -- ---- reconciliation: books 422 vs bank 422 ----
  select * into r from reconciliation_accounts where account_id = sav;
  if r.unexplained_cents = 0 and r.books_balance_cents = 10422 and r.bank_balance_cents = 10622 then results := results || 'PASS Savings reconciliation: $0 unexplained after recording interest'::text; else failures := failures || ('FAIL reconciliation ' || coalesce(r::text, 'null')); end if;
  if not exists (select 1 from reconciliation_unlinked_items where account_id = sav and source_type = 'interest')
  then results := results || 'PASS the interest entry counts as linked to its bank transaction'::text; else failures := failures || 'FAIL unlinked interest'::text; end if;

  -- ---- a checking account may also earn interest ----
  perform resolve_bank_transaction('ichk', 'interest', '{}');
  if pg_temp.bal(chk) = 1050 and pg_temp.bal(ii) = 472 then results := results || 'PASS a checking account can record interest too'::text; else failures := failures || ('FAIL checking interest ' || pg_temp.bal(chk) || '/' || pg_temp.bal(ii)); end if;

  -- ---- bank feed + activity list (two linked interest rows now exist: Savings i1 and Checking ichk) ----
  if (select state from bank_feed where id = 'i1') = 'recorded' and (select match_kind from bank_feed where id = 'i1') = 'interest'
     and (select count(*) from money_activity where kind = 'interest' and bank_linked and category = 'Interest Income') = 2
  then results := results || 'PASS bank feed + activity list show it as bank interest, linked'::text; else failures := failures || 'FAIL feed/activity'::text; end if;

  -- ---- undo ----
  perform undo_bank_resolution('i1');
  if pg_temp.bal(sav) = 10000 and (select voided_at is not null from bank_interest where amount_cents = 422)
     and (select state from bank_feed where id = 'i1') = 'needs_review'
     and (select count(*) from journal_entries where source_type = 'interest') = 3
  then results := results || 'PASS undo reverses the entry (never deletes), voids the interest, frees the bank row'::text; else failures := failures || ('FAIL undo ' || pg_temp.bal(sav)); end if;
  select * into r from dashboard_summary('2026-06-30', '2026-06-01', '2026-06-30');
  if r.money_in_cents = 50 and r.profit_cents = 50 then results := results || 'PASS after undo only the other interest remains in money in / profit'::text; else failures := failures || ('FAIL after undo ' || r.money_in_cents); end if;
  perform resolve_bank_transaction('i1', 'interest', '{}');
  if pg_temp.bal(sav) = 10422 then results := results || 'PASS can be recorded again after undo'::text; else failures := failures || 'FAIL re-record'::text; end if;

  -- ---- tenant isolation ----
  perform set_config('request.jwt.claims', json_build_object('sub', b, 'role', 'authenticated')::text, true);
  if (select count(*) from bank_interest) = 0 and (select count(*) from money_activity where kind = 'interest') = 0
  then results := results || 'PASS B cannot see A''s interest'::text; else failures := failures || 'FAIL B reads'::text; end if;
  begin perform resolve_bank_transaction('i2', 'interest', '{}'); failures := failures || 'FAIL B resolved A''s transaction';
  exception when others then if sqlstate = 'P0002' then results := results || 'PASS B cannot record A''s bank transaction'::text; else failures := failures || ('FAIL B resolve ' || sqlstate); end if; end;
  begin perform undo_bank_resolution('i1'); failures := failures || 'FAIL B undid A''s link';
  exception when others then if sqlstate = 'P0002' then results := results || 'PASS B cannot undo A''s link'::text; else failures := failures || ('FAIL B undo ' || sqlstate); end if; end;
  perform resolve_bank_transaction('ib1', 'interest', '{}');
  if (select count(*) from bank_interest) = 1 and (select amount_cents from bank_interest) = 999 then results := results || 'PASS B records their own interest'::text; else failures := failures || 'FAIL B own'::text; end if;
  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  if (select count(*) from bank_interest) = 3 and not exists (select 1 from bank_interest where amount_cents = 999)
  then results := results || 'PASS A does not see B''s interest'::text; else failures := failures || 'FAIL A sees B'::text; end if;

  -- ---- editing the amount of a linked interest row is blocked at the DB (service-level change) ----
  reset role;
  begin
    update bank_interest set amount_cents = 500 where user_id = a and voided_at is null and amount_cents = 422;
    set constraints all immediate;
    failures := failures || 'FAIL changed a linked interest amount';
  exception when others then if sqlstate = '23514' then results := results || 'PASS changing a linked interest amount is refused'::text; else failures := failures || ('FAIL amount edit ' || sqlstate || ' ' || sqlerrm); end if; end;
  set constraints all deferred;

  begin
    set constraints all immediate;
    results := results || 'PASS all deferred ledger and link checks hold on the final state'::text;
  exception when others then failures := failures || ('FAIL final deferred checks: ' || sqlerrm); end;

  if array_length(failures,1) is null then
    raise exception 'ROLLED BACK - ALL PASS (% checks)', array_length(results,1);
  else
    raise exception 'ROLLED BACK - % FAILURES: %', array_length(failures,1), array_to_string(failures,' | ');
  end if;
end
$test$;
