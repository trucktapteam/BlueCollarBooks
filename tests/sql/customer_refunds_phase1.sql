-- Customer refunds, PHASE 1 tests (database foundation). Needs db/migrations/2026-12-13_customer_refunds_phase1.sql applied.
-- Covers: provisioning, refund-account eligibility, the four scenarios at ledger level, caps, dates, ownership, guards,
-- direct-write protection, bank matching/undo, atomic rollback, application history, privileges, final deferred checks.
-- NOT covered here (needs Phase 2 reporting/status): see customer_refunds_phase2_reporting.sql. Two-session concurrency lives in
-- tests/concurrency/customer_refunds_concurrency.mjs (a single DO block cannot prove concurrency).
-- One DO block, always rolls back. Success = message starts 'ROLLED BACK - ALL PASS'. Run only against a disposable database.
do $test$
declare
  a uuid := '00000000-0000-4000-8000-0000000000aa';
  b uuid := '00000000-0000-4000-8000-0000000000bb';
  d uuid := '00000000-0000-4000-8000-0000000000dd';   -- user who already has a conflicting account name
  e uuid := '00000000-0000-4000-8000-0000000000ee';   -- user who has never been seeded
  chk uuid; sav uuid; card uuid; old_acct uuid; petty uuid; ar uuid; inc uuid; contra uuid; equip uuid; b_chk uuid; b_ar uuid;
  p1 uuid; p2 uuid; p3 uuid; p4 uuid; p5 uuid; p6 uuid; p7 uuid; p9 uuid; p10 uuid; p11 uuid; p12 uuid; p13 uuid; p14 uuid; p15 uuid; p16 uuid; p17 uuid; p18 uuid; pb uuid;
  r1 uuid; r2 uuid; r3 uuid; r4 uuid; r5 uuid; rid uuid; rm uuid; rx uuid; mid uuid; ent uuid; rev uuid; orig uuid;
  man uuid; lnacct uuid; d_chk uuid; d_contra uuid; d_user uuid; pd uuid; rd uuid;
  ar0 bigint; inc0 bigint; chk0 bigint; sav0 bigint; contra0 bigint; equip0 bigint; petty0 bigint; ar_b bigint; inc_b bigint; chk_b bigint; contra_b bigint; net_b bigint;
  rn uuid; fx0 text; fx1 text;
  v bigint; n int; n2 int; n3 int; msg text; rec record; app_created timestamptz; app_id uuid;
  results text[] := '{}'; failures text[] := '{}';
begin
  -- ---------------------------------------------------------------- helpers
  execute $f$ create function pg_temp.bal(p uuid) returns bigint language sql as $g$ select coalesce((select balance_cents from account_balances where account_id = p), 0) $g$ $f$;
  execute $f$ create function pg_temp.dr(p_e uuid, p_a uuid) returns bigint language sql as $g$ select coalesce(sum(debit_cents), 0) from journal_lines where entry_id = p_e and account_id = p_a $g$ $f$;
  execute $f$ create function pg_temp.cr(p_e uuid, p_a uuid) returns bigint language sql as $g$ select coalesce(sum(credit_cents), 0) from journal_lines where entry_id = p_e and account_id = p_a $g$ $f$;
  execute $f$ create function pg_temp.ent(p_r uuid) returns uuid language sql as $g$ select id from journal_entries where source_type = 'customer_refund' and source_id = p_r::text and reverses_entry_id is null $g$ $f$;
  execute $f$ create function pg_temp.expect_err(p_sql text, p_code text, p_immediate boolean default false) returns text language plpgsql as $g$
    begin
      execute p_sql;
      if p_immediate then set constraints all immediate; end if;
      return 'no error';
    exception when others then
      if sqlstate = p_code then return 'ok'; end if;
      return 'wrong error ' || sqlstate || ': ' || sqlerrm;
    end $g$ $f$;
  -- diagnostics helpers: d()/dt() return NULL when actual = expected, otherwise "label actual=... expected=..." (used with concat_ws so a passing check is NULL)
  execute $f$ create function pg_temp.d(p_label text, p_actual bigint, p_expected bigint) returns text language sql as $g$
    select case when p_actual is not distinct from p_expected then null else p_label || ' actual=' || coalesce(p_actual::text, 'null') || ' expected=' || coalesce(p_expected::text, 'null') end $g$ $f$;
  execute $f$ create function pg_temp.dt(p_label text, p_actual text, p_expected text) returns text language sql as $g$
    select case when p_actual is not distinct from p_expected then null else p_label || ' actual=' || coalesce(p_actual, 'null') || ' expected=' || coalesce(p_expected, 'null') end $g$ $f$;
  -- side-effect fingerprint (as the current role): refunds / entries / lines / matches / live matches / total debits / total credits
  execute $f$ create function pg_temp.fx() returns text language sql as $g$
    select (select count(*) from customer_refunds) || '/' || (select count(*) from journal_entries) || '/' || (select count(*) from journal_lines) || '/' || (select count(*) from bank_matches)
        || '/' || (select count(*) from bank_matches where undone_at is null) || '/' || (select coalesce(sum(debit_total), 0) from account_balances) || '/' || (select coalesce(sum(credit_total), 0) from account_balances) $g$ $f$;

  -- ---------------------------------------------------------------- fixtures (as the owner role)
  insert into auth.users (id,email,aud,role) values (a,'ta@example.invalid','authenticated','authenticated'),(b,'tb@example.invalid','authenticated','authenticated'),
    (d,'td@example.invalid','authenticated','authenticated'),(e,'te@example.invalid','authenticated','authenticated');
  insert into plaid_items (id,user_id,item_id,access_token) values ('pi-a',a,'item-a','x'),('pi-b',b,'item-b','x'),('pi-d',d,'item-d','x');
  insert into bank_accounts (id,user_id,name,last4,balance,last_updated,subtype,plaid_item_id,plaid_account_id) values
    ('bk1',a,'Checking','1111',0,'x',null,'item-a','pa1'),('bk2',a,'Savings','2222',0,'x',null,'item-a','pa2'),
    ('bk3',a,'Visa','3333',0,'x','credit card','item-a','pa3'),('bk4',a,'Old Checking','4444',0,'x',null,'item-a','pa4'),
    ('bkb',b,'B Checking','9999',0,'x',null,'item-b','pab'),
    ('bkd',d,'D Checking','5555',0,'x','checking','item-d','pad'),
    -- a manually maintained account: NO Plaid connection at all (both plaid columns null), no subtype
    ('bkm',a,'Manual Savings','7777',0,'x',null,null,null),
    -- a bank-linked asset account whose subtype is not cash (a loan the bank reports as an asset-side row)
    ('bkl',a,'Equipment Loan Acct','8888',0,'x','loan','item-a','pal');
  insert into accounts (user_id, name, type) values (b, 'My Custom Category', 'expense');              -- user-created, must survive seeding
  insert into accounts (user_id, name, type) values (d, 'Sales Refunds & Adjustments', 'expense');     -- name collision, must not be touched or duplicated
  insert into accounts (user_id, name, type) values (a, 'Petty Cash Box', 'asset');                    -- an asset that is NOT a bank/cash account
  perform seed_chart_of_accounts(a); perform seed_chart_of_accounts(b); perform seed_chart_of_accounts(d);
  select id into chk from accounts where bank_account_id = 'bk1'; select id into sav from accounts where bank_account_id = 'bk2';
  select id into card from accounts where bank_account_id = 'bk3'; select id into old_acct from accounts where bank_account_id = 'bk4';
  select id into b_chk from accounts where bank_account_id = 'bkb';
  select id into man from accounts where bank_account_id = 'bkm'; select id into lnacct from accounts where bank_account_id = 'bkl';
  select id into d_chk from accounts where bank_account_id = 'bkd';
  select id into d_contra from accounts where user_id = d and system_key = 'sales_refunds';
  select id into d_user from accounts where user_id = d and system_key is null and lower(name) = 'sales refunds & adjustments';
  insert into customers (id,user_id,name) values ('cd',d,'D Co');
  select id into petty from accounts where user_id = a and name = 'Petty Cash Box';
  select id into ar from accounts where user_id = a and system_key = 'accounts_receivable';
  select id into equip from accounts where user_id = a and system_key = 'equipment';
  select id into inc from accounts where user_id = a and system_key = 'income';
  select id into contra from accounts where user_id = a and system_key = 'sales_refunds';
  select id into b_ar from accounts where user_id = b and system_key = 'accounts_receivable';
  update accounts set is_active = false where id = old_acct;
  insert into customers (id,user_id,name) values ('c1',a,'ACME'),('c2',a,'Other Co'),('cb',b,'B Co');

  -- ================================================================ 1. provisioning of Sales Refunds & Adjustments
  if contra is not null and (select type from accounts where id = contra) = 'income'
     and (select count(*) from accounts where user_id = a and lower(name) = 'sales refunds & adjustments') = 1
     and _category_name_reserved(a, 'Sales Refunds & Adjustments')
  then results := results || 'PASS the contra account exists once, is income type, and its name is reserved'::text; else failures := failures || 'FAIL contra account provisioning'::text; end if;
  perform seed_chart_of_accounts(a); perform seed_chart_of_accounts(a);
  if (select count(*) from accounts where user_id = a and system_key = 'sales_refunds') = 1
  then results := results || 'PASS seeding again is idempotent (no duplicate account)'::text; else failures := failures || 'FAIL seed idempotence'::text; end if;
  if (select count(*) from accounts where user_id = b and name = 'My Custom Category' and type = 'expense' and system_key is null) = 1
  then results := results || 'PASS an existing user-created account is not modified by seeding'::text; else failures := failures || 'FAIL user account changed'::text; end if;
  -- name collision: the user-created account keeps its id, name, type and no system key; the system account is created ONCE under a fallback name
  if (select count(*) from accounts where user_id = d and lower(name) = 'sales refunds & adjustments') = 1
     and (select type from accounts where user_id = d and lower(name) = 'sales refunds & adjustments') = 'expense'
     and (select system_key from accounts where user_id = d and lower(name) = 'sales refunds & adjustments') is null
     and (select count(*) from accounts where user_id = d and system_key = 'sales_refunds') = 1
     and (select type from accounts where user_id = d and system_key = 'sales_refunds') = 'income'
     and (select name from accounts where user_id = d and system_key = 'sales_refunds') = 'Sales Refunds & Adjustments (system)'
  then results := results || 'PASS a user account with the reserved name is left untouched and the system account is still provisioned once under a fallback name'::text; else failures := failures || 'FAIL name collision handling'::text; end if;
  perform seed_chart_of_accounts(d); perform seed_chart_of_accounts(d);
  if (select count(*) from accounts where user_id = d and system_key = 'sales_refunds') = 1 and (select count(*) from accounts where user_id = d and lower(name) like 'sales refunds & adjustments%') = 2
  then results := results || 'PASS re-seeding after a name collision creates no further accounts'::text; else failures := failures || 'FAIL collision idempotence'::text; end if;
  if not exists (select 1 from accounts where user_id = e)
  then results := results || 'PASS provisioning is lazy: a user who has never been seeded gets nothing from the migration'::text; else failures := failures || 'FAIL eager provisioning'::text; end if;

  -- ---------------------------------------------------------------- a user B payment (for ownership tests)
  perform set_config('request.jwt.claims', json_build_object('sub', b, 'role', 'authenticated')::text, true);
  set local role authenticated;
  perform save_invoice('{"id":"ib1","invoice_number":"B-1","customer":"B Co","customer_id":"cb","amount":10000,"status":"Sent","invoice_date":"2026-06-01"}', '[]');
  pb := record_payment('cb', '2026-06-02', 12000, b_chk, '[{"invoice_id":"ib1","amount_cents":10000}]', 'check', null, null);
  rid := record_customer_refund(pb, null, '2026-06-03', 2000, b_chk, 'B overpayment');
  reset role;

  -- ---------------------------------------------------------------- user A fixtures
  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  set local role authenticated;
  perform save_invoice('{"id":"i1","invoice_number":"1001","customer":"ACME","customer_id":"c1","amount":50000,"status":"Sent","invoice_date":"2026-06-01"}', '[]');
  perform save_invoice('{"id":"i2","invoice_number":"1002","customer":"ACME","customer_id":"c1","amount":50000,"status":"Sent","invoice_date":"2026-06-02"}', '[]');
  perform save_invoice('{"id":"i3","invoice_number":"1003","customer":"ACME","customer_id":"c1","amount":50000,"status":"Sent","invoice_date":"2026-06-03"}', '[]');
  perform save_invoice('{"id":"i4","invoice_number":"1004","customer":"ACME","customer_id":"c1","amount":50000,"status":"Sent","invoice_date":"2026-06-04"}', '[]');
  perform save_invoice('{"id":"i5","invoice_number":"1005","customer":"ACME","customer_id":"c1","amount":30000,"status":"Sent","invoice_date":"2026-06-05"}', '[]');
  perform save_invoice('{"id":"i6","invoice_number":"1006","customer":"ACME","customer_id":"c1","amount":50000,"status":"Sent","invoice_date":"2026-06-06"}', '[]');
  perform save_invoice('{"id":"i7","invoice_number":"1007","customer":"ACME","customer_id":"c1","amount":50000,"status":"Sent","invoice_date":"2026-06-07"}', '[]');
  perform save_invoice('{"id":"i9","invoice_number":"1009","customer":"Other Co","customer_id":"c2","amount":10000,"status":"Sent","invoice_date":"2026-06-09"}', '[]');
  perform save_invoice('{"id":"i10","invoice_number":"1010","customer":"ACME","customer_id":"c1","amount":40000,"status":"Sent","invoice_date":"2026-08-01"}', '[]');
  perform save_invoice('{"id":"i11","invoice_number":"1011","customer":"ACME","customer_id":"c1","amount":30000,"status":"Sent","invoice_date":"2026-08-01"}', '[]');
  perform save_invoice('{"id":"i12","invoice_number":"1012","customer":"ACME","customer_id":"c1","amount":20000,"status":"Sent","invoice_date":"2026-08-02"}', '[]');

  -- BASELINE. Every invoice above is already posted, so A/R and gross income are CUMULATIVE for the rest of the suite. Independent arithmetic for user A:
  --   50,000 x 6 (i1,i2,i3,i4,i6,i7) + 30,000 (i5) + 10,000 (i9) + 40,000 (i10) + 30,000 (i11) + 20,000 (i12) = 430,000 cents of A/R and of gross income.
  -- Later checks assert both these absolute figures and changes RELATIVE to the baseline captured here.
  ar0 := pg_temp.bal(ar); inc0 := pg_temp.bal(inc); chk0 := pg_temp.bal(chk); sav0 := pg_temp.bal(sav); contra0 := pg_temp.bal(contra); equip0 := pg_temp.bal(equip); petty0 := pg_temp.bal(petty);
  msg := concat_ws('; ', pg_temp.d('A/R', ar0, 430000), pg_temp.d('gross income', inc0, 430000), pg_temp.d('Checking', chk0, 0), pg_temp.d('Savings', sav0, 0),
                   pg_temp.d('Sales Refunds contra', contra0, 0), pg_temp.d('Equipment', equip0, 0), pg_temp.d('Petty Cash Box', petty0, 0));
  if msg = '' then results := results || 'PASS fixture baseline: 11 invoices post 430,000 to A/R and to gross income; every other user A account starts at 0'::text; else failures := failures || ('FAIL fixture baseline: ' || msg); end if;

  -- ================================================================ 2. SCENARIO A: returning an accidental overpayment
  p1 := record_payment('c1', '2026-06-10', 60000, chk, '[{"invoice_id":"i1","amount_cents":50000}]', 'check', '#1', null);
  msg := concat_ws('; ', pg_temp.d('A/R after the payment', pg_temp.bal(ar), 370000), pg_temp.d('A/R vs baseline (ar0 - 60,000)', pg_temp.bal(ar), ar0 - 60000),
                   pg_temp.d('Checking vs baseline (+60,000)', pg_temp.bal(chk), chk0 + 60000), pg_temp.d('gross income unchanged', pg_temp.bal(inc), inc0),
                   pg_temp.d('Savings', pg_temp.bal(sav), sav0), pg_temp.d('Sales Refunds contra', pg_temp.bal(contra), contra0), pg_temp.d('Equipment', pg_temp.bal(equip), equip0), pg_temp.d('Petty Cash Box', pg_temp.bal(petty), petty0));
  if msg = '' then results := results || 'PASS before the refund: A/R fell by the full 60,000 payment (430,000 - 60,000 = 370,000); 50,000 settles i1 and the extra 10,000 is a customer credit'::text; else failures := failures || ('FAIL scenario A setup: ' || msg); end if;
  r1 := record_customer_refund(p1, null, '2026-06-20', 10000, chk, 'accidental overpayment');
  ent := pg_temp.ent(r1);
  -- single-transaction effect: Dr A/R 10,000 / Cr Checking 10,000, two lines. Cumulative: A/R 370,000 + 10,000 = 380,000; Checking 60,000 - 10,000 = 50,000; income untouched.
  msg := concat_ws('; ', pg_temp.d('refund entry exists (1 = yes)', (ent is not null)::int, 1), pg_temp.d('entry Dr A/R', pg_temp.dr(ent, ar), 10000), pg_temp.d('entry Cr bank', pg_temp.cr(ent, chk), 10000),
                   pg_temp.d('entry lines', (select count(*) from journal_lines where entry_id = ent), 2),
                   pg_temp.d('entry total debits', (select coalesce(sum(debit_cents), 0)::bigint from journal_lines where entry_id = ent), 10000),
                   pg_temp.d('entry total credits', (select coalesce(sum(credit_cents), 0)::bigint from journal_lines where entry_id = ent), 10000),
                   pg_temp.dt('refund kind', (select kind from customer_refunds where id = r1), 'overpayment'),
                   pg_temp.d('A/R after the refund', pg_temp.bal(ar), 380000), pg_temp.d('A/R vs baseline (ar0 - 60,000 + 10,000)', pg_temp.bal(ar), ar0 - 60000 + 10000),
                   pg_temp.d('Checking after the refund', pg_temp.bal(chk), 50000), pg_temp.d('Checking vs baseline (+60,000 - 10,000)', pg_temp.bal(chk), chk0 + 60000 - 10000),
                   pg_temp.d('gross income unchanged', pg_temp.bal(inc), inc0), pg_temp.d('Savings', pg_temp.bal(sav), sav0), pg_temp.d('Sales Refunds contra', pg_temp.bal(contra), contra0),
                   pg_temp.d('Equipment', pg_temp.bal(equip), equip0), pg_temp.d('Petty Cash Box', pg_temp.bal(petty), petty0));
  if msg = '' then results := results || 'PASS overpayment refund posts Dr Accounts Receivable / Cr bank and touches no income'::text; else failures := failures || ('FAIL scenario A posting: ' || msg); end if;
  msg := pg_temp.expect_err(format('select record_customer_refund(%L, null, ''2026-06-21'', 1, %L)', p1, chk), '23514');
  if msg = 'ok' then results := results || 'PASS cannot return more than the unapplied part of the payment'::text; else failures := failures || ('FAIL overpayment cap: ' || msg); end if;
  if (select balance_cents from invoice_balances where invoice_id = 'i1') = 0 and (select applied_cents from invoice_balances where invoice_id = 'i1') = 50000
  then results := results || 'PASS the invoice outstanding balance is unchanged by returning the overpayment'::text; else failures := failures || 'FAIL invoice balance after overpayment refund'::text; end if;

  -- ================================================================ 3. SCENARIO B: partial refund of a fully paid invoice (several partials)
  p2 := record_payment('c1', '2026-06-11', 50000, chk, '[{"invoice_id":"i2","amount_cents":50000}]', 'check', '#2', null);
  -- snapshot just before the sales refund. Cumulative arithmetic: A/R 380,000 (after scenario A) - 50,000 (p2) = 330,000; Checking 50,000 + 50,000 = 100,000; gross income 430,000.
  ar_b := pg_temp.bal(ar); inc_b := pg_temp.bal(inc); chk_b := pg_temp.bal(chk); contra_b := pg_temp.bal(contra); net_b := inc_b + contra_b;
  msg := concat_ws('; ', pg_temp.d('A/R before the sales refund', ar_b, 330000), pg_temp.d('gross income before', inc_b, 430000), pg_temp.d('Checking before', chk_b, 100000), pg_temp.d('contra before', contra_b, 0), pg_temp.d('net revenue before', net_b, 430000));
  if msg = '' then results := results || 'PASS before the sales refund: A/R 330,000, gross income 430,000, Checking 100,000, net revenue 430,000'::text; else failures := failures || ('FAIL scenario B setup: ' || msg); end if;
  r2 := record_customer_refund(p2, 'i2', '2026-06-25', 5000, chk, 'price adjustment');
  ent := pg_temp.ent(r2);
  -- single-transaction effect: Dr Sales Refunds & Adjustments 5,000 / Cr Checking 5,000. The contra account is income-type, so its CREDIT-normal balance is -5,000 and it lowers NET revenue by $50
  -- (430,000 - 5,000 = 425,000) while gross invoice income (430,000) and A/R (330,000) do not move.
  msg := concat_ws('; ', pg_temp.d('refund entry exists (1 = yes)', (ent is not null)::int, 1), pg_temp.d('entry Dr contra', pg_temp.dr(ent, contra), 5000), pg_temp.d('entry Cr bank', pg_temp.cr(ent, chk), 5000),
                   pg_temp.d('entry lines', (select count(*) from journal_lines where entry_id = ent), 2),
                   pg_temp.d('entry total debits', (select coalesce(sum(debit_cents), 0)::bigint from journal_lines where entry_id = ent), 5000),
                   pg_temp.d('entry total credits', (select coalesce(sum(credit_cents), 0)::bigint from journal_lines where entry_id = ent), 5000),
                   pg_temp.d('entry Dr A/R', pg_temp.dr(ent, ar), 0), pg_temp.d('entry Cr A/R', pg_temp.cr(ent, ar), 0), pg_temp.d('entry Dr/Cr income', pg_temp.dr(ent, inc) + pg_temp.cr(ent, inc), 0),
                   pg_temp.dt('refund kind', (select kind from customer_refunds where id = r2), 'sales'),
                   pg_temp.d('A/R unchanged', pg_temp.bal(ar), ar_b), pg_temp.d('A/R absolute', pg_temp.bal(ar), 330000),
                   pg_temp.d('gross invoice income unchanged', pg_temp.bal(inc), inc_b), pg_temp.d('gross invoice income absolute', pg_temp.bal(inc), 430000),
                   pg_temp.d('Checking vs before (-5,000)', pg_temp.bal(chk), chk_b - 5000), pg_temp.d('Checking absolute', pg_temp.bal(chk), 95000),
                   pg_temp.d('contra debit total', (select debit_total from account_balances where account_id = contra), 5000), pg_temp.d('contra credit total', (select credit_total from account_balances where account_id = contra), 0),
                   pg_temp.d('contra balance (credit-normal: a debit is negative)', pg_temp.bal(contra), contra_b - 5000), pg_temp.d('contra balance absolute', pg_temp.bal(contra), -5000),
                   pg_temp.d('NET revenue (gross income + contra balance) falls by 5,000', pg_temp.bal(inc) + pg_temp.bal(contra), net_b - 5000), pg_temp.d('NET revenue absolute', pg_temp.bal(inc) + pg_temp.bal(contra), 425000),
                   pg_temp.d('Savings', pg_temp.bal(sav), sav0), pg_temp.d('Equipment', pg_temp.bal(equip), equip0), pg_temp.d('Petty Cash Box', pg_temp.bal(petty), petty0));
  if msg = '' then results := results || 'PASS sales refund posts Dr Sales Refunds & Adjustments / Cr bank; it cuts net revenue by $50 while gross invoice income and A/R are untouched'::text; else failures := failures || ('FAIL scenario B posting: ' || msg); end if;
  if (select balance_cents from invoice_balances where invoice_id = 'i2') = 0
  then results := results || 'PASS a sales refund never makes the paid invoice owe money again'::text; else failures := failures || 'FAIL refund reopened invoice'::text; end if;
  r3 := record_customer_refund(p2, 'i2', '2026-06-26', 20000, chk);
  r4 := record_customer_refund(p2, 'i2', '2026-06-27', 25000, chk);
  msg := pg_temp.expect_err(format('select record_customer_refund(%L, ''i2'', ''2026-06-28'', 1, %L)', p2, chk), '23514');
  if msg = 'ok' then results := results || 'PASS multiple partial refunds add up and the total can never pass what the payment paid toward the invoice'::text; else failures := failures || ('FAIL multiple partials: ' || msg); end if;
  perform void_customer_refund(r3);
  r5 := record_customer_refund(p2, 'i2', '2026-06-28', 20000, chk);
  msg := pg_temp.expect_err(format('select record_customer_refund(%L, ''i2'', ''2026-06-29'', 1, %L)', p2, chk), '23514');
  if msg = 'ok' and (select count(*) from customer_refunds where payment_id = p2 and voided_at is null) = 3 and (select sum(amount_cents) from customer_refunds where payment_id = p2 and voided_at is null) = 50000
  then results := results || 'PASS voiding a refund frees its amount for a corrected one (void and re-record), and the cap still holds'::text; else failures := failures || ('FAIL void then re-record: ' || msg); end if;

  -- ================================================================ 4. SCENARIO C inside a combined payment: full refund + overpayment on the SAME payment
  p3 := record_payment('c1', '2026-06-12', 60000, chk, '[{"invoice_id":"i3","amount_cents":50000}]', 'check', '#3', null);
  perform record_customer_refund(p3, 'i3', '2026-06-30', 50000, chk, 'cancelled');
  perform record_customer_refund(p3, null, '2026-06-30', 10000, chk, 'also paid too much');
  msg := concat_ws(' | ', nullif(pg_temp.expect_err(format('select record_customer_refund(%L, null, ''2026-07-01'', 1, %L)', p3, chk), '23514'), 'ok'), nullif(pg_temp.expect_err(format('select record_customer_refund(%L, ''i3'', ''2026-07-01'', 1, %L)', p3, chk), '23514'), 'ok'));
  if msg = '' then results := results || 'PASS a full sales refund plus an overpayment refund on one payment are allowed up to the payment total and not a cent more'::text; else failures := failures || ('FAIL combined refunds: ' || msg); end if;

  -- ================================================================ 5. payment applied to several invoices
  p4 := record_payment('c1', '2026-06-13', 80000, chk, '[{"invoice_id":"i4","amount_cents":50000},{"invoice_id":"i5","amount_cents":30000}]', 'check', '#4', null);
  perform record_customer_refund(p4, 'i4', '2026-07-01', 50000, chk);
  perform record_customer_refund(p4, 'i5', '2026-07-01', 30000, chk);
  msg := concat_ws(' | ', nullif(pg_temp.expect_err(format('select record_customer_refund(%L, ''i4'', ''2026-07-02'', 1, %L)', p4, chk), '23514'), 'ok'), nullif(pg_temp.expect_err(format('select record_customer_refund(%L, ''i5'', ''2026-07-02'', 1, %L)', p4, chk), '23514'), 'ok'));
  if msg = '' then results := results || 'PASS each invoice a payment was applied to has its own refund limit'::text; else failures := failures || ('FAIL split-payment caps: ' || msg); end if;

  -- a partially paid invoice cannot take a sales refund (deferred limitation) and a payment not applied to an invoice cannot refund it
  p5 := record_payment('c1', '2026-06-14', 30000, chk, '[{"invoice_id":"i6","amount_cents":30000}]', 'check', '#5', null);
  msg := pg_temp.expect_err(format('select record_customer_refund(%L, ''i6'', ''2026-07-01'', 1000, %L)', p5, chk), '23514');
  if msg = 'ok' then results := results || 'PASS a partially paid invoice cannot take a sales refund'::text; else failures := failures || ('FAIL partial invoice: ' || msg); end if;
  msg := pg_temp.expect_err(format('select record_customer_refund(%L, ''i1'', ''2026-07-01'', 1000, %L)', p5, chk), '23514');
  if msg = 'ok' then results := results || 'PASS a payment cannot refund an invoice it was never applied to'::text; else failures := failures || ('FAIL not applied: ' || msg); end if;

  -- ================================================================ 6. two payments on the same invoice
  p6 := record_payment('c1', '2026-06-15', 20000, chk, '[{"invoice_id":"i7","amount_cents":20000}]', 'check', '#6', null);
  p7 := record_payment('c1', '2026-06-16', 30000, chk, '[{"invoice_id":"i7","amount_cents":30000}]', 'check', '#7', null);
  perform record_customer_refund(p6, 'i7', '2026-07-01', 20000, chk);
  perform record_customer_refund(p7, 'i7', '2026-07-01', 30000, chk);
  msg := pg_temp.expect_err(format('select record_customer_refund(%L, ''i7'', ''2026-07-02'', 1, %L)', p6, chk), '23514');
  if msg = 'ok' and (select coalesce(sum(amount_cents),0) from customer_refunds where invoice_id = 'i7' and voided_at is null) = 50000
  then results := results || 'PASS refunds on two payments for one invoice each respect their own payment and the invoice total'::text; else failures := failures || ('FAIL two payments one invoice: ' || msg); end if;
  msg := pg_temp.expect_err(format('select void_payment(%L)', p7), '23514');
  if msg = 'ok' then results := results || 'PASS a payment applied to a refunded invoice cannot be voided while that refund is active'::text; else failures := failures || ('FAIL void payment of refunded invoice: ' || msg); end if;

  -- ================================================================ 7. dates, ownership, voided payment
  p9 := record_payment('c1', '2026-07-01', 10000, chk, '[]', 'check', '#9', null);
  msg := pg_temp.expect_err(format('select record_customer_refund(%L, null, ''2026-06-30'', 1000, %L)', p9, chk), '23514');
  if msg = 'ok' then results := results || 'PASS a refund cannot be dated before the payment'::text; else failures := failures || ('FAIL date before payment: ' || msg); end if;
  msg := pg_temp.expect_err(format('select record_customer_refund(%L, null, %L, 1000, %L)', p9, (current_date + 1)::text, chk), '23514');
  if msg = 'ok' then results := results || 'PASS a refund cannot be dated in the future'::text; else failures := failures || ('FAIL future date: ' || msg); end if;
  perform record_customer_refund(p9, null, '2026-07-01', 1000, chk, 'same day as the payment');
  results := results || 'PASS a refund may be dated the same day as the payment'::text;
  msg := pg_temp.expect_err(format('select record_customer_refund(%L, null, ''2026-07-02'', 100, %L)', pb, chk), 'P0002');
  if msg = 'ok' then results := results || 'PASS user A cannot refund user B''s payment'::text; else failures := failures || ('FAIL cross-user refund: ' || msg); end if;
  p10 := record_payment('c2', '2026-07-01', 10000, chk, '[{"invoice_id":"i9","amount_cents":10000}]', 'check', '#10', null);
  msg := pg_temp.expect_err(format('select record_customer_refund(%L, ''i9'', ''2026-07-02'', 100, %L)', p9, chk), '23514');
  if msg = 'ok' then results := results || 'PASS another customer''s invoice cannot be refunded against this customer''s payment'::text; else failures := failures || ('FAIL cross-customer refund: ' || msg); end if;
  p11 := record_payment('c1', '2026-07-01', 5000, chk, '[]', 'check', '#11', null);
  perform void_payment(p11);
  msg := pg_temp.expect_err(format('select record_customer_refund(%L, null, ''2026-07-02'', 100, %L)', p11, chk), '23514');
  if msg = 'ok' then results := results || 'PASS a voided payment cannot be refunded'::text; else failures := failures || ('FAIL refund of voided payment: ' || msg); end if;

  -- ================================================================ 8. refund account eligibility
  p12 := record_payment('c1', '2026-07-02', 20000, chk, '[]', 'check', '#12', null);
  n := 0;
  for rec in select x.label, x.acct from (values ('Equipment (system asset)', equip), ('Accounts Receivable', ar), ('non-bank asset (Petty Cash Box)', petty), ('credit card account', card),
                                              ('inactive account', old_acct), ('another user''s account', b_chk), ('Sales Refunds & Adjustments (income)', contra), ('account that does not exist', gen_random_uuid()),
                                              ('bank-linked asset with a loan subtype', lnacct)) as x(label, acct) loop
    msg := pg_temp.expect_err(format('select record_customer_refund(%L, null, ''2026-07-03'', 100, %L)', p12, rec.acct), '23514');
    if msg = 'ok' then n := n + 1; else failures := failures || ('FAIL account ' || rec.label || ' was not refused: ' || msg); end if;
  end loop;
  if n = 9 then results := results || 'PASS refunds are refused from equipment, receivables, a non-bank asset, a card, an inactive account, another user''s account, income, a missing account and a loan-subtype account'::text; end if;
  -- a manually maintained account with NO Plaid connection is eligible (bank-linked means a bank_accounts row in BCB, not a live Plaid link)
  rid := record_customer_refund(p12, null, '2026-07-03', 500, man, 'paid from a manual account');
  if (select account_id from customer_refunds where id = rid) = man and pg_temp.cr(pg_temp.ent(rid), man) = 500
     and (select plaid_account_id from bank_accounts where id = 'bkm') is null and (select plaid_item_id from bank_accounts where id = 'bkm') is null
  then results := results || 'PASS a manually maintained bank account with no Plaid connection can pay a refund'::text; else failures := failures || 'FAIL manual account refund'::text; end if;
  rid := record_customer_refund(p12, null, '2026-07-03', 1000, sav, 'paid from savings, not the deposit account');
  if (select account_id from customer_refunds where id = rid) = sav and pg_temp.cr(pg_temp.ent(rid), sav) = 1000
  then results := results || 'PASS a refund may be paid from a different eligible bank account than the original deposit'::text; else failures := failures || 'FAIL refund from another bank account'::text; end if;

  -- ---------------- name collision end to end (user D owns an EXPENSE account named "Sales Refunds & Adjustments")
  reset role;
  perform set_config('request.jwt.claims', json_build_object('sub', d, 'role', 'authenticated')::text, true);
  set local role authenticated;
  perform save_invoice('{"id":"di1","invoice_number":"D1","customer":"D Co","customer_id":"cd","amount":20000,"status":"Sent","invoice_date":"2026-06-01"}', '[]');
  pd := record_payment('cd', '2026-06-10', 20000, d_chk, '[{"invoice_id":"di1","amount_cents":20000}]', 'check', '#d', null);
  rd := record_customer_refund(pd, 'di1', '2026-06-20', 3000, d_chk, 'sales refund with a name collision');
  reset role;
  -- user D: invoice 20,000 (Dr A/R / Cr income), payment 20,000 (Dr D Checking / Cr A/R), sales refund 3,000 (Dr system contra / Cr D Checking). D Checking = 17,000; D A/R = 0.
  -- The system contra account is income-type (credit-normal), so a 3,000 DEBIT is a balance of -3,000.
  ent := pg_temp.ent(rd);
  msg := concat_ws('; ', pg_temp.d('entry exists (1 = yes)', (ent is not null)::int, 1), pg_temp.d('entry lines', (select count(*) from journal_lines where entry_id = ent), 2),
                   pg_temp.d('entry Dr system contra', pg_temp.dr(ent, d_contra), 3000), pg_temp.d('entry Cr system contra', pg_temp.cr(ent, d_contra), 0),
                   pg_temp.d('entry Cr D Checking', pg_temp.cr(ent, d_chk), 3000),
                   pg_temp.d('entry Dr user account', pg_temp.dr(ent, d_user), 0), pg_temp.d('entry Cr user account', pg_temp.cr(ent, d_user), 0),
                   pg_temp.d('system contra debit total', (select debit_total from account_balances where account_id = d_contra), 3000),
                   pg_temp.d('system contra credit total', (select credit_total from account_balances where account_id = d_contra), 0),
                   pg_temp.d('system contra balance (credit-normal)', pg_temp.bal(d_contra), -3000),
                   pg_temp.d('user account balance', pg_temp.bal(d_user), 0), pg_temp.d('user account lines ever posted', (select count(*) from journal_lines where account_id = d_user), 0),
                   pg_temp.d('D Checking balance', pg_temp.bal(d_chk), 17000),
                   pg_temp.dt('user account name', (select name from accounts where id = d_user), 'Sales Refunds & Adjustments'),
                   pg_temp.dt('user account type', (select type from accounts where id = d_user), 'expense'),
                   pg_temp.dt('user account system_key', coalesce((select system_key from accounts where id = d_user), '<none>'), '<none>'),
                   pg_temp.dt('system contra name', (select name from accounts where id = d_contra), 'Sales Refunds & Adjustments (system)'),
                   pg_temp.dt('system contra type', (select type from accounts where id = d_contra), 'income'));
  if msg = ''
  then results := results || 'PASS the refund posts to the system_key account, never to the user''s same-named account, which is unchanged'::text; else failures := failures || ('FAIL collision posting: ' || msg); end if;
  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  set local role authenticated;

  -- ================================================================ 9. guards: a payment/invoice with an active refund cannot be changed financially
  msg := pg_temp.expect_err(format('select update_payment(%L, ''c1'', ''2026-06-10'', 70000, %L, ''[{"invoice_id":"i1","amount_cents":50000}]'')', p1, chk), '23514');
  if msg = 'ok' then results := results || 'PASS payment amount cannot change while it has a refund'::text; else failures := failures || ('FAIL amount edit: ' || msg); end if;
  msg := pg_temp.expect_err(format('select update_payment(%L, ''c1'', ''2026-06-12'', 60000, %L, ''[{"invoice_id":"i1","amount_cents":50000}]'')', p1, chk), '23514');
  if msg = 'ok' then results := results || 'PASS payment date cannot change while it has a refund'::text; else failures := failures || ('FAIL date edit: ' || msg); end if;
  msg := pg_temp.expect_err(format('select update_payment(%L, ''c2'', ''2026-06-10'', 60000, %L, ''[]'')', p1, chk), '23514');
  if msg = 'ok' then results := results || 'PASS payment customer cannot change while it has a refund'::text; else failures := failures || ('FAIL customer edit: ' || msg); end if;
  msg := pg_temp.expect_err(format('select update_payment(%L, ''c1'', ''2026-06-10'', 60000, %L, ''[{"invoice_id":"i1","amount_cents":50000}]'')', p1, sav), '23514');
  if msg = 'ok' then results := results || 'PASS payment deposit account cannot change while it has a refund'::text; else failures := failures || ('FAIL deposit edit: ' || msg); end if;
  msg := pg_temp.expect_err(format('select update_payment(%L, ''c1'', ''2026-06-10'', 60000, %L, ''[{"invoice_id":"i1","amount_cents":40000}]'')', p1, chk), '23514');
  if msg = 'ok' then results := results || 'PASS applications cannot be reallocated while the payment has a refund'::text; else failures := failures || ('FAIL reallocation: ' || msg); end if;
  msg := pg_temp.expect_err(format('select void_payment(%L)', p1), '23514');
  if msg = 'ok' then results := results || 'PASS a payment with a refund cannot be voided'::text; else failures := failures || ('FAIL void: ' || msg); end if;
  msg := pg_temp.expect_err(format('select apply_payment_to_invoices(%L, ''[{"invoice_id":"i12","amount_cents":1000}]'')', p1), '23514');
  if msg = 'ok' then results := results || 'PASS applying a payment that has a refund is refused'::text; else failures := failures || ('FAIL apply: ' || msg); end if;
  perform update_payment(p1, 'c1', '2026-06-10', 60000, chk, '[{"invoice_id":"i1","amount_cents":50000}]', 'wire', '#1-new', 'note edited');
  if (select reference from payments where id = p1) = '#1-new' and (select method from payments where id = p1) = 'wire' and (select notes from payments where id = p1) = 'note edited'
  then results := results || 'PASS notes, reference and method can still be edited on a payment with a refund'::text; else failures := failures || 'FAIL non-financial edit'::text; end if;
  msg := pg_temp.expect_err('select save_invoice(''{"id":"i2","invoice_number":"1002","customer":"ACME","customer_id":"c1","amount":60000,"status":"Sent","invoice_date":"2026-06-02"}'', ''[]'')', '23514');
  if msg = 'ok' then results := results || 'PASS the amount of a refunded invoice cannot change'::text; else failures := failures || ('FAIL invoice amount edit: ' || msg); end if;
  msg := pg_temp.expect_err('select set_invoice_status(''i2'', ''Draft'')', '23514');
  if msg = 'ok' then results := results || 'PASS a refunded invoice cannot be returned to Draft'::text; else failures := failures || ('FAIL return to draft: ' || msg); end if;
  perform save_invoice('{"id":"i2","invoice_number":"1002","customer":"ACME","customer_id":"c1","amount":50000,"status":"Sent","invoice_date":"2026-06-02","po_number":"PO-9"}', '[]');
  if (select po_number from invoices where id = 'i2') = 'PO-9'
  then results := results || 'PASS non-financial invoice fields (PO number) can still be edited on a refunded invoice'::text; else failures := failures || 'FAIL non-financial invoice edit'::text; end if;
  -- once the refund is undone the payment can be changed again
  p13 := record_payment('c1', '2026-07-03', 30000, chk, '[]', 'check', '#13', null);
  rid := record_customer_refund(p13, null, '2026-07-04', 1000, chk);
  perform void_customer_refund(rid);
  perform update_payment(p13, 'c1', '2026-07-03', 40000, chk, '[]', 'check', '#13', null);
  if (select amount_cents from payments where id = p13) = 40000
  then results := results || 'PASS after the refund is voided the payment can be edited again (void and re-record)'::text; else failures := failures || 'FAIL edit after void'::text; end if;

  -- ================================================================ 10. voiding a refund: reversal, nothing edited, idempotent, no editing/deleting rows
  p14 := record_payment('c1', '2026-07-06', 20000, chk, '[]', 'check', '#14', null);
  rid := record_customer_refund(p14, null, '2026-07-07', 5000, chk);
  orig := pg_temp.ent(rid);
  perform void_customer_refund(rid);
  select id into rev from journal_entries where reverses_entry_id = orig;
  if rev is not null and pg_temp.cr(rev, ar) = 5000 and pg_temp.dr(rev, chk) = 5000 and pg_temp.dr(orig, ar) = 5000 and pg_temp.cr(orig, chk) = 5000
     and (select voided_at from customer_refunds where id = rid) is not null
  then results := results || 'PASS voiding posts a reversal that references the original; the original entry and refund row are preserved'::text; else failures := failures || 'FAIL void reversal'::text; end if;
  select count(*) into n from journal_entries; perform void_customer_refund(rid);
  if (select count(*) from journal_entries) = n then results := results || 'PASS voiding twice posts nothing more'::text; else failures := failures || 'FAIL double void'::text; end if;
  reset role;
  begin update customer_refunds set amount_cents = 1 where id = rid; failures := failures || 'FAIL edited a refund amount'::text;
  exception when others then if sqlstate = '23514' then results := results || 'PASS a refund row cannot be edited'::text; else failures := failures || ('FAIL refund edit ' || sqlstate); end if; end;
  begin update customer_refunds set voided_at = null where id = rid; failures := failures || 'FAIL restored a voided refund'::text;
  exception when others then if sqlstate = '23514' then results := results || 'PASS a voided refund cannot be restored'::text; else failures := failures || ('FAIL un-void ' || sqlstate); end if; end;
  begin delete from customer_refunds where id = r1; failures := failures || 'FAIL deleted a posted refund'::text;
  exception when others then if sqlstate = '23503' then results := results || 'PASS a posted refund cannot be deleted'::text; else failures := failures || ('FAIL delete ' || sqlstate); end if; end;
  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  set local role authenticated;

  -- ================================================================ 11. direct table writes by a signed-in user are denied
  n := 0;
  for rec in select x.label, x.stmt from (values
      ('insert customer_refunds', 'insert into customer_refunds (user_id,payment_id,kind,refund_date,amount_cents,account_id) values (auth.uid(), gen_random_uuid(), ''overpayment'', ''2026-07-01'', 1, gen_random_uuid())'),
      ('update customer_refunds', 'update customer_refunds set notes = ''x'''),
      ('delete customer_refunds', 'delete from customer_refunds'),
      ('insert history', 'insert into payment_application_history (user_id,application_id,payment_id,invoice_id,amount_cents,application_created_at,valid_from,end_event,end_reason) values (auth.uid(), gen_random_uuid(), gen_random_uuid(), ''x'', 1, now(), now(), ''deleted'', ''x'')'),
      ('update history', 'update payment_application_history set end_reason = ''x'''),
      ('delete history', 'delete from payment_application_history'),
      ('update payment_applications', 'update payment_applications set amount_cents = 1'),
      ('delete payment_applications', 'delete from payment_applications')) as x(label, stmt) loop
    msg := pg_temp.expect_err(rec.stmt, '42501');
    if msg = 'ok' then n := n + 1; else failures := failures || ('FAIL signed-in direct write allowed: ' || rec.label || ' ' || msg); end if;
  end loop;
  if n = 8 then results := results || 'PASS signed-in users cannot write customer_refunds, the history, or payment applications directly'::text; end if;

  -- ================================================================ 12. bank feed: record, undo, re-record, match, candidates, atomic failure
  p15 := record_payment('c1', '2026-07-05', 30000, chk, '[]', 'check', '#15', null);
  reset role;
  -- DATE SEPARATION: duplicate protection (_bank_candidates) offers any unmatched live refund from the same account with the same amount dated
  -- within 14 days (abs(refund_date - bank_date) <= 14) of the bank row. Earlier sections of this suite record 10000-cent refunds from Checking on
  -- 2026-06-20 and 2026-06-30, so every bank row below is dated 2026-08-10 or later (at least 41 days away) and every refund recorded in this section
  -- is dated 2026-08-10 or later. All dates are on/after the payment date (p15, 2026-07-05) and in the past. The only intended 14-day candidate is
  -- rx (2026-08-20, 10000) for t_x (2026-08-20, 10000); t_ok's own refunds are either voided or matched, so they are never candidates.
  insert into plaid_transactions (id,user_id,plaid_item_id,plaid_account_id,date,name,amount,pending) values
    ('t_ok',a,'item-a','pa1','2026-08-10','REFUND ACME',10000,false),
    ('t_in',a,'item-a','pa1','2026-08-10','DEPOSIT',-10000,false),
    ('t_card',a,'item-a','pa3','2026-08-10','CARD REFUND',5000,false),
    ('t_x',a,'item-a','pa1','2026-08-20','REFUND ACME 2',10000,false),
    ('t_wrong',a,'item-a','pa1','2026-08-11','REFUND ACME 3',7777,false);
  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  set local role authenticated;

  mid := resolve_bank_transaction('t_ok', 'customer_refund', jsonb_build_object('payment_id', p15, 'notes', 'returned by wire'));
  select cr.id into rid from customer_refunds cr join bank_matches m on m.customer_refund_id = cr.id where m.id = mid;
  ent := pg_temp.ent(rid);
  if mid is not null and ent is not null and pg_temp.dr(ent, ar) = 10000 and pg_temp.cr(ent, chk) = 10000
     and (select created_event from bank_matches where id = mid) and (select kind from bank_matches where id = mid) = 'customer_refund'
     and (select state from bank_feed where id = 't_ok') = 'recorded' and (select match_kind from bank_feed where id = 't_ok') = 'customer_refund'
  then results := results || 'PASS recording a money-out row as a customer refund posts it, links it, and the feed shows it recorded'::text; else failures := failures || 'FAIL bank record'::text; end if;
  msg := pg_temp.expect_err(format('select resolve_bank_transaction(''t_ok'', ''customer_refund'', jsonb_build_object(''payment_id'', %L))', p15), '23505');
  if msg = 'ok' then results := results || 'PASS the same bank row cannot be recorded twice'::text; else failures := failures || ('FAIL duplicate record: ' || msg); end if;
  msg := pg_temp.expect_err(format('select resolve_bank_transaction(''t_in'', ''customer_refund'', jsonb_build_object(''payment_id'', %L))', p15), '23514');
  if msg = 'ok' then results := results || 'PASS money coming in cannot be recorded as a customer refund'::text; else failures := failures || ('FAIL wrong direction: ' || msg); end if;
  msg := pg_temp.expect_err('select resolve_bank_transaction(''t_x'', ''customer_refund'', ''{}''::jsonb)', '23514');
  if msg = 'ok' then results := results || 'PASS recording a customer refund requires choosing the payment'::text; else failures := failures || ('FAIL missing payment: ' || msg); end if;
  select count(*) into n from customer_refunds; select count(*) into n2 from journal_entries; select count(*) into n3 from bank_matches;
  msg := pg_temp.expect_err(format('select resolve_bank_transaction(''t_card'', ''customer_refund'', jsonb_build_object(''payment_id'', %L, ''confirm_new'', true))', p15), '23514');
  if msg = 'ok' and (select count(*) from customer_refunds) = n and (select count(*) from journal_entries) = n2 and (select count(*) from bank_matches) = n3
  then results := results || 'PASS a failed refund (card account) leaves no refund, no journal entry and no bank match behind (atomic)'::text; else failures := failures || ('FAIL atomic rollback: ' || msg); end if;

  perform undo_bank_resolution('t_ok');
  if (select undone_reason from bank_matches where id = mid) = 'You undid it.' and (select voided_at from customer_refunds where id = rid) is not null
     and exists (select 1 from journal_entries where reverses_entry_id = ent) and (select state from bank_feed where id = 't_ok') = 'needs_review'
     and not exists (select 1 from bank_matches where plaid_transaction_id = 't_ok' and undone_at is null)
  then results := results || 'PASS Undo voids the refund with a reversal, keeps the old match as history, and returns the row to review'::text; else failures := failures || 'FAIL undo'::text; end if;
  mid := resolve_bank_transaction('t_ok', 'customer_refund', jsonb_build_object('payment_id', p15));
  if (select count(*) from customer_refunds where payment_id = p15) = 2 and (select count(*) from customer_refunds where payment_id = p15 and voided_at is null) = 1
     and (select count(*) from bank_matches where plaid_transaction_id = 't_ok') = 2 and (select count(*) from bank_matches where plaid_transaction_id = 't_ok' and undone_at is null) = 1
  then results := results || 'PASS the undone bank row can be recorded again: one voided and one active refund, one old and one live match'::text; else failures := failures || 'FAIL re-record'::text; end if;

  rm := record_customer_refund(p15, null, '2026-08-11', 7777, chk, 'paid by check');
  mid := match_bank_transaction('t_wrong', 'customer_refund', rm::text);
  if (select created_event from bank_matches where id = mid) = false then results := results || 'PASS an already-recorded refund can be matched to its bank row'::text; else failures := failures || 'FAIL manual match'::text; end if;
  -- (a) rm is ALREADY linked to t_wrong, so linking it to a second bank row is refused by the one-live-link rule (23505), not by the amount rule.
  fx0 := pg_temp.fx();
  msg := pg_temp.expect_err(format('select match_bank_transaction(''t_x'', ''customer_refund'', %L)', rm::text), '23505');
  fx1 := pg_temp.fx();
  if msg = 'ok' and fx0 = fx1 and not exists (select 1 from bank_matches where plaid_transaction_id = 't_x')
     and (select count(*) from bank_matches where customer_refund_id = rm and undone_at is null) = 1
     and (select plaid_transaction_id from bank_matches where customer_refund_id = rm and undone_at is null) = 't_wrong'
  then results := results || 'PASS a refund that is already linked to one bank row cannot be linked to a second (23505), and nothing changes'::text;
  else failures := failures || ('FAIL already-linked refund: ' || msg || '; side effects before=' || fx0 || ' after=' || fx1); end if;
  -- (b) rn is a NEW, UNMATCHED refund of 2,000 (rm is out of play above). t_x is 10,000, so only the amount rule can reject this link (23514).
  -- Cap check: p15 paid 30,000 unapplied; live refunds on it are t_ok's 10,000 + rm 7,777 + rn 2,000 = 19,777 here, and 29,777 once rx (10,000) is added below.
  -- rn is 2,000, not 10,000, so it is never a duplicate-candidate for t_x (candidates need the same amount).
  rn := record_customer_refund(p15, null, '2026-08-12', 2000, chk, 'unmatched; used to test amount-mismatch rejection');
  fx0 := pg_temp.fx();
  msg := pg_temp.expect_err(format('select match_bank_transaction(''t_x'', ''customer_refund'', %L)', rn::text), '23514');
  fx1 := pg_temp.fx();
  if msg = 'ok' and fx0 = fx1 and not exists (select 1 from bank_matches where plaid_transaction_id = 't_x') and not exists (select 1 from bank_matches where customer_refund_id = rn)
     and (select voided_at from customer_refunds where id = rn) is null and (select state from bank_feed where id = 't_x') = 'needs_review'
  then results := results || 'PASS a refund of a different amount cannot be matched to the bank row (23514); no match, refund, journal entry or balance changed'::text;
  else failures := failures || ('FAIL mismatched match: ' || msg || '; side effects before=' || fx0 || ' after=' || fx1); end if;
  perform undo_bank_resolution('t_wrong');
  if (select voided_at from customer_refunds where id = rm) is null and not exists (select 1 from journal_entries where reverses_entry_id = pg_temp.ent(rm))
  then results := results || 'PASS undoing a match to an existing refund releases the link and leaves the refund recorded'::text; else failures := failures || 'FAIL undo of a manual match'::text; end if;
  rx := record_customer_refund(p15, null, '2026-08-20', 10000, chk, 'second one');
  msg := concat_ws('; ', pg_temp.d('live refunds on p15 (10,000 + 7,777 + 2,000 + 10,000)', (select coalesce(sum(amount_cents), 0)::bigint from customer_refunds where payment_id = p15 and voided_at is null), 29777),
                   pg_temp.d('payment p15 amount (cap)', (select amount_cents from payments where id = p15), 30000));
  if msg = '' and 29777 <= 30000 then results := results || 'PASS refunds on p15 total 29,777 of its 30,000, within the cap'::text; else failures := failures || ('FAIL p15 refund total: ' || msg); end if;
  -- exactly one eligible candidate for t_x: rx (same account, same amount, 0 days apart). Checked as the signed-in user via the
  -- candidate function, then the warning itself is asserted by SQLSTATE and by message.
  reset role;
  select count(*), min(target_id) into n, msg from _bank_candidates(a, (select t from plaid_transactions t where t.id = 't_x'));
  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  set local role authenticated;
  if n = 1 and msg = rx::text
  then results := results || 'PASS the duplicate-warning bank row has exactly one eligible candidate: the 2026-08-20 refund'::text; else failures := failures || ('FAIL candidate count for t_x: ' || n || ' / ' || coalesce(msg, 'none')); end if;
  msg := null;
  begin
    perform resolve_bank_transaction('t_x', 'customer_refund', jsonb_build_object('payment_id', p15));
    failures := failures || 'FAIL duplicate warning: no error raised'::text;
  exception when others then
    if sqlstate = 'BC001' and sqlerrm = 'You already recorded something that looks like this. Match it instead, or confirm this is a separate one.'
    then results := results || 'PASS an unmatched refund of the same amount is offered as a match before a duplicate can be recorded (SQLSTATE BC001 and the expected message)'::text;
    else failures := failures || ('FAIL candidate warning: got ' || sqlstate || ': ' || sqlerrm); end if;
  end;
  mid := match_bank_transaction('t_wrong', 'customer_refund', rm::text);
  perform void_customer_refund(rm);
  set constraints all immediate;
  if (select undone_reason from bank_matches where id = mid) = 'The recorded item was voided.'
  then results := results || 'PASS voiding a matched refund releases its bank link automatically'::text; else failures := failures || 'FAIL void releases match'::text; end if;
  set constraints all deferred;

  -- ================================================================ 13. application history (deleted AND modified allocations)
  p16 := record_payment('c1', '2026-08-01', 100000, chk, '[{"invoice_id":"i10","amount_cents":40000},{"invoice_id":"i11","amount_cents":30000}]', 'check', '#16', null);
  select created_at, id into app_created, app_id from payment_applications where payment_id = p16 and invoice_id = 'i10';
  perform update_payment(p16, 'c1', '2026-08-01', 100000, chk, '[{"invoice_id":"i10","amount_cents":40000},{"invoice_id":"i11","amount_cents":30000}]', 'check', '#16', 'only a note changed');
  if not exists (select 1 from payment_application_history where payment_id = p16) and (select created_at from payment_applications where id = app_id) = app_created
  then results := results || 'PASS re-saving a payment with the same allocations changes nothing and records no history (original timestamps kept)'::text; else failures := failures || 'FAIL no-op edit history'::text; end if;
  perform update_payment(p16, 'c1', '2026-08-01', 100000, chk, '[{"invoice_id":"i10","amount_cents":25000},{"invoice_id":"i11","amount_cents":30000}]', 'check', '#16', null);
  select * into rec from payment_application_history where payment_id = p16 and invoice_id = 'i10';
  if rec.end_event = 'modified' and rec.amount_cents = 40000 and rec.new_amount_cents = 25000 and rec.end_reason = 'payment_edited' and rec.user_id = a and rec.ended_by = a
     and rec.application_created_at = app_created and rec.payment_date = date '2026-08-01' and rec.application_id = app_id
     and (select amount_cents from payment_applications where id = app_id) = 25000 and (select created_at from payment_applications where id = app_id) = app_created
  then results := results || 'PASS a changed allocation is updated in place and the old amount, dates, owner, actor and reason are preserved'::text; else failures := failures || ('FAIL modified history ' || coalesce(rec.end_event, 'none')); end if;
  perform update_payment(p16, 'c1', '2026-08-01', 100000, chk, '[{"invoice_id":"i11","amount_cents":30000}]', 'check', '#16', null);
  if exists (select 1 from payment_application_history where payment_id = p16 and invoice_id = 'i10' and end_event = 'deleted' and amount_cents = 25000 and end_reason = 'payment_edited')
  then results := results || 'PASS a dropped allocation is recorded as deleted with its last amount'::text; else failures := failures || 'FAIL deleted history'::text; end if;
  perform void_payment(p16);
  if exists (select 1 from payment_application_history where payment_id = p16 and invoice_id = 'i11' and end_event = 'deleted' and end_reason = 'payment_voided' and amount_cents = 30000)
     and (select count(*) from payment_application_history where payment_id = p16) = 3
  then results := results || 'PASS voiding a payment records its allocations as deleted with the reason payment_voided'::text; else failures := failures || 'FAIL void history'::text; end if;

  -- direct (service-level) changes are captured too: modified and deleted
  p17 := record_payment('c1', '2026-08-02', 20000, chk, '[{"invoice_id":"i12","amount_cents":20000}]', 'check', '#17', null);
  reset role;
  perform set_config('bcb.app_change_reason', '', true);
  update payment_applications set amount_cents = 19000 where payment_id = p17;
  if exists (select 1 from payment_application_history where payment_id = p17 and end_event = 'modified' and amount_cents = 20000 and new_amount_cents = 19000 and end_reason = 'changed')
  then results := results || 'PASS a direct UPDATE of an allocation is captured as modified'::text; else failures := failures || 'FAIL direct update history'::text; end if;
  select count(*) into n from payment_application_history where payment_id = p17;
  update payment_applications set amount_cents = amount_cents where payment_id = p17;
  if (select count(*) from payment_application_history where payment_id = p17) = n then results := results || 'PASS an update that changes nothing records nothing'::text; else failures := failures || 'FAIL noop update history'::text; end if;
  begin update payment_applications set invoice_id = 'i11' where payment_id = p17; failures := failures || 'FAIL moved an allocation'::text;
  exception when others then if sqlstate = '23514' then results := results || 'PASS an allocation cannot be moved to another invoice or payment'::text; else failures := failures || ('FAIL move allocation ' || sqlstate); end if; end;
  delete from payment_applications where payment_id = p17;
  if exists (select 1 from payment_application_history where payment_id = p17 and end_event = 'deleted' and amount_cents = 19000 and end_reason = 'changed')
  then results := results || 'PASS a direct DELETE of an allocation is captured as deleted'::text; else failures := failures || 'FAIL direct delete history'::text; end if;
  begin update payment_application_history set end_reason = 'tampered'; failures := failures || 'FAIL history was edited'::text;
  exception when others then if sqlstate = '23514' then results := results || 'PASS the history cannot be edited, even by the owner role'::text; else failures := failures || ('FAIL history update ' || sqlstate); end if; end;
  begin delete from payment_application_history; failures := failures || 'FAIL history was deleted'::text;
  exception when others then if sqlstate = '23514' then results := results || 'PASS the history cannot be deleted, even by the owner role'::text; else failures := failures || ('FAIL history delete ' || sqlstate); end if; end;
  perform set_config('request.jwt.claims', json_build_object('sub', b, 'role', 'authenticated')::text, true);
  set local role authenticated;
  if (select count(*) from payment_application_history) = 0 and (select count(*) from customer_refunds where user_id = a) = 0 and (select count(*) from customer_refunds) = 1
  then results := results || 'PASS user B sees none of user A''s history or refunds, only their own refund'::text; else failures := failures || 'FAIL history/refund RLS'::text; end if;
  reset role;

  -- ================================================================ 14. direct writes by a privileged role still cannot bypass the rules
  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  p18 := (select id from payments where user_id = a and reference = '#9');
  begin
    insert into customer_refunds (user_id, payment_id, kind, refund_date, amount_cents, account_id) values (a, p18, 'overpayment', '2026-07-05', 999999, chk) returning id into rid;
    perform _sync_customer_refund_posting(a, rid); set constraints all immediate;
    failures := failures || 'FAIL a direct over-cap insert was accepted'::text;
  exception when others then if sqlstate = '23514' then results := results || 'PASS a direct insert over the cap is refused at commit time'::text; else failures := failures || ('FAIL direct over-cap ' || sqlstate || sqlerrm); end if; end;
  set constraints all deferred;
  begin
    insert into customer_refunds (user_id, payment_id, kind, refund_date, amount_cents, account_id) values (a, p18, 'overpayment', '2026-07-05', 100, card) returning id into rid;
    perform _sync_customer_refund_posting(a, rid); set constraints all immediate;
    failures := failures || 'FAIL a direct insert from a card account was accepted'::text;
  exception when others then if sqlstate = '23514' then results := results || 'PASS a direct insert from an ineligible account is refused at commit time'::text; else failures := failures || ('FAIL direct card ' || sqlstate || sqlerrm); end if; end;
  set constraints all deferred;
  begin
    insert into customer_refunds (user_id, payment_id, kind, refund_date, amount_cents, account_id) values (a, p18, 'overpayment', '2026-07-05', 100, chk);
    set constraints all immediate;
    failures := failures || 'FAIL a direct insert with no ledger entry was accepted'::text;
  exception when others then if sqlstate = '23514' then results := results || 'PASS a direct insert that was never posted to the books is refused at commit time'::text; else failures := failures || ('FAIL direct unposted ' || sqlstate || sqlerrm); end if; end;
  set constraints all deferred;
  begin update payments set amount_cents = amount_cents + 1 where id = p1; failures := failures || 'FAIL direct payment amount change'::text;
  exception when others then if sqlstate = '23514' then results := results || 'PASS a direct change to a refunded payment''s amount is refused'::text; else failures := failures || ('FAIL direct payment ' || sqlstate); end if; end;
  begin update payment_applications set amount_cents = amount_cents - 1 where payment_id = p1; failures := failures || 'FAIL direct application change'::text;
  exception when others then if sqlstate = '23514' then results := results || 'PASS a direct change to a refunded payment''s allocations is refused'::text; else failures := failures || ('FAIL direct application ' || sqlstate); end if; end;
  begin update invoices set amount = amount + 1 where id = 'i2'; failures := failures || 'FAIL direct invoice amount change'::text;
  exception when others then if sqlstate = '23514' then results := results || 'PASS a direct change to a refunded invoice''s amount is refused'::text; else failures := failures || ('FAIL direct invoice ' || sqlstate); end if; end;
  update payments set notes = 'direct note edit' where id = p1;
  results := results || 'PASS a direct non-financial edit of a refunded payment is allowed'::text;

  -- ================================================================ 15. ledger integrity, privileges, views
  if not exists (select 1 from journal_lines where user_id = a group by entry_id having sum(debit_cents) <> sum(credit_cents))
  then results := results || 'PASS every journal entry of user A balances'::text; else failures := failures || 'FAIL unbalanced entry'::text; end if;
  if (select count(*) from journal_entries where user_id = a and source_type = 'customer_refund' and reverses_entry_id is null) = (select count(*) from customer_refunds where user_id = a)
     and not exists (select 1 from journal_entries x where x.source_type = 'customer_refund' and x.reverses_entry_id is not null and not exists (select 1 from journal_entries o where o.id = x.reverses_entry_id and o.source_type = 'customer_refund'))
  then results := results || 'PASS every refund has exactly one original entry and every reversal points at a refund entry'::text; else failures := failures || 'FAIL refund entries'::text; end if;
  if has_function_privilege('authenticated', 'public.record_customer_refund(uuid,text,date,bigint,uuid,text)', 'execute') and has_function_privilege('authenticated', 'public.void_customer_refund(uuid)', 'execute')
     and not has_function_privilege('anon', 'public.record_customer_refund(uuid,text,date,bigint,uuid,text)', 'execute') and not has_function_privilege('anon', 'public.void_customer_refund(uuid)', 'execute')
  then results := results || 'PASS only signed-in users can run the two refund functions; anonymous cannot'::text; else failures := failures || 'FAIL api privileges'::text; end if;
  n := 0;
  for rec in select p.oid::regprocedure::text as sig from pg_proc p where p.pronamespace = 'public'::regnamespace
              and p.proname in ('_lock_payment','_lock_invoice_apps','_require_read_committed','_validate_refund_account','_customer_refund_debit_account','_payment_refund_restriction',
                                '_check_invoice_refunds','_check_invoice_refunds_locked','_check_customer_refund_payment','_sync_customer_refund_posting','_check_customer_refund',
                                '_write_customer_refund','_void_customer_refund','_tg_customer_refund_guard','customer_refunds_block_delete_when_posted','_tg_customer_refund_check',
                                '_tg_payment_refund_guard','_tg_payment_refund_check','_tg_app_refund_guard','_tg_app_history','_tg_app_refund_check','_tg_history_append_only',
                                '_tg_invoice_refund_guard','_tg_invoice_refund_check') loop
    n := n + 1;
    if has_function_privilege('authenticated', rec.sig::regprocedure, 'execute') or has_function_privilege('anon', rec.sig::regprocedure, 'execute')
    then failures := failures || ('FAIL internal function exposed: ' || rec.sig); end if;
  end loop;
  if n = 24 then results := results || 'PASS all 24 internal refund functions are closed to signed-in and anonymous users'::text; else failures := failures || ('FAIL expected 24 internal functions, found ' || n); end if;
  if has_table_privilege('authenticated', 'public.customer_refunds', 'select') and not has_table_privilege('authenticated', 'public.customer_refunds', 'insert')
     and not has_table_privilege('authenticated', 'public.customer_refunds', 'update') and not has_table_privilege('authenticated', 'public.customer_refunds', 'delete')
     and not has_table_privilege('anon', 'public.customer_refunds', 'select')
     and has_table_privilege('authenticated', 'public.payment_application_history', 'select') and not has_table_privilege('authenticated', 'public.payment_application_history', 'insert')
     and not has_table_privilege('anon', 'public.payment_application_history', 'select')
     and (select relrowsecurity from pg_class where oid = 'public.customer_refunds'::regclass) and (select relrowsecurity from pg_class where oid = 'public.payment_application_history'::regclass)
  then results := results || 'PASS the new tables are select-only for signed-in users, closed to anonymous users, and have row level security'::text; else failures := failures || 'FAIL table privileges'::text; end if;
  if (select count(*) from pg_class where relnamespace = 'public'::regnamespace and relname in ('bank_feed','reconciliation_unlinked_items','money_activity') and 'security_invoker=true' = any(reloptions)) = 3
  then results := results || 'PASS the three replaced views still run with the caller''s rights'::text; else failures := failures || 'FAIL security_invoker'::text; end if;

  begin
    set constraints all immediate;
    results := results || 'PASS every deferred ledger, link and refund check holds on the final state'::text;
  exception when others then failures := failures || ('FAIL final deferred checks: ' || sqlerrm); end;

  if array_length(failures,1) is null then
    raise exception 'ROLLED BACK - ALL PASS (% checks)', array_length(results,1);
  else
    raise exception 'ROLLED BACK - % FAILURES (% checks passed, % failed; % recorded in total): %', array_length(failures,1), coalesce(array_length(results,1),0), array_length(failures,1), coalesce(array_length(results,1),0) + array_length(failures,1), array_to_string(failures,' | ');
  end if;
end
$test$;
