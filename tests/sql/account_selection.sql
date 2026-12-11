-- Account selection tests: nothing a bank connection returns reaches the books without an explicit choice; abandoned or
-- cancelled connections are removed; other people's connections cannot be touched; signed-in users cannot call the
-- selection functions or read the staging table. One DO block, always rolls back.
-- Success = message starts 'ROLLED BACK - ALL PASS'.
do $test$
declare
  a uuid := '00000000-0000-4000-8000-0000000000aa';
  b uuid := '00000000-0000-4000-8000-0000000000bb';
  r jsonb; st text; n int; d boolean;
  results text[] := '{}'; failures text[] := '{}';
begin
  insert into auth.users (id,email,aud,role) values (a,'ta@example.invalid','authenticated','authenticated'),(b,'tb@example.invalid','authenticated','authenticated');

  -- an existing, active connection with one account (must never be touched)
  insert into plaid_items (id,user_id,item_id,access_token) values ('pi-act',a,'item-act','x');
  insert into bank_accounts (id,user_id,name,last4,balance,last_updated,plaid_item_id,plaid_account_id,subtype) values
    ('bk-exist',a,'Bank Checking','0000',11000,'x','item-act','pa-exist','checking');
  if (select status from plaid_items where item_id = 'item-act') = 'active'
  then results := results || 'PASS existing connections default to active'::text; else failures := failures || 'FAIL default status'::text; end if;

  -- a pending connection that returned THREE accounts (two cards and one that looks like an existing account)
  insert into plaid_items (id,user_id,item_id,access_token,status,pending_expires_at) values
    ('pi-p',a,'item-p','x','pending_selection',now() + interval '1 hour'),
    ('pi-exp',a,'item-exp','x','pending_selection',now() - interval '1 minute'),
    ('pi-dup',a,'item-dup','x','pending_selection',now() + interval '1 hour'),
    ('pi-none',a,'item-none','x','pending_selection',now() + interval '1 hour'),
    ('pi-pb',b,'item-pb','x','pending_selection',now() + interval '1 hour');
  insert into plaid_staged_accounts (user_id,item_id,plaid_account_id,name,last4,subtype,balance_cents,blocked_reason) values
    (a,'item-p','pa-s1','Bank Credit Card','3333','credit card',41000,null),
    (a,'item-p','pa-s2','Bank Business Credit Card','9999','credit card',502000,null),
    (a,'item-p','pa-s3','Bank Checking','0000','checking',11000,'Looks like an account you already track'),
    (a,'item-exp','pa-e1','Expired Card','1234','credit card',1000,null),
    (a,'item-dup','pa-exist','Dup','0000','checking',1,null),
    (a,'item-none','pa-n1','Card N','5555','credit card',1,null),
    (b,'item-pb','pa-b1','B Card','7777','credit card',1,null);

  -- ---- nothing is added by staging alone ----
  if (select count(*) from bank_accounts where plaid_account_id in ('pa-s1','pa-s2','pa-s3','pa-e1','pa-n1','pa-b1')) = 0
  then results := results || 'PASS staged accounts are not in the books until confirmed'::text; else failures := failures || 'FAIL staged leaked'::text; end if;

  -- ---- choosing nothing / unknown / blocked / already connected is refused, and nothing is created ----
  begin perform confirm_staged_accounts(a, 'item-p', '{}'); failures := failures || 'FAIL empty selection accepted'::text;
  exception when others then get stacked diagnostics st = returned_sqlstate; if st = '22023' then results := results || 'PASS an empty selection is refused'::text; else failures := failures || ('FAIL empty ' || st); end if; end;
  begin perform confirm_staged_accounts(a, 'item-p', '{pa-nope}'); failures := failures || 'FAIL unknown id accepted'::text;
  exception when others then get stacked diagnostics st = returned_sqlstate; if st = '22023' then results := results || 'PASS an account Plaid did not return is refused'::text; else failures := failures || ('FAIL unknown ' || st); end if; end;
  begin perform confirm_staged_accounts(a, 'item-p', '{pa-s3}'); failures := failures || 'FAIL blocked accepted'::text;
  exception when others then get stacked diagnostics st = returned_sqlstate; if st = '22023' then results := results || 'PASS a blocked (looks-like-existing) account cannot be added'::text; else failures := failures || ('FAIL blocked ' || st); end if; end;
  begin perform confirm_staged_accounts(a, 'item-dup', '{pa-exist}'); failures := failures || 'FAIL duplicate accepted'::text;
  exception when others then get stacked diagnostics st = returned_sqlstate; if st = '23505' then results := results || 'PASS an account id that is already connected is never created twice'::text; else failures := failures || ('FAIL dup ' || st); end if; end;
  if (select count(*) from bank_accounts where user_id = a) = 1 and (select status from plaid_items where item_id = 'item-p') = 'pending_selection'
  then results := results || 'PASS refused selections change nothing'::text; else failures := failures || 'FAIL refused changed data'::text; end if;

  -- ---- other people's connections ----
  begin perform confirm_staged_accounts(b, 'item-p', '{pa-s1}'); failures := failures || 'FAIL cross-user confirm'::text;
  exception when others then get stacked diagnostics st = returned_sqlstate; if st = '42501' then results := results || 'PASS another user cannot confirm my connection'::text; else failures := failures || ('FAIL cross ' || st); end if; end;
  if not discard_pending_item(b, 'item-p') and exists (select 1 from plaid_items where item_id = 'item-p')
  then results := results || 'PASS another user cannot discard my connection'::text; else failures := failures || 'FAIL cross discard'::text; end if;

  -- ---- expiry ----
  begin perform confirm_staged_accounts(a, 'item-exp', '{pa-e1}'); failures := failures || 'FAIL expired accepted'::text;
  exception when others then get stacked diagnostics st = returned_sqlstate; if st = '22023' then results := results || 'PASS an expired selection cannot be confirmed'::text; else failures := failures || ('FAIL expired ' || st); end if; end;

  -- ---- choosing ONE of the two cards ----
  r := confirm_staged_accounts(a, 'item-p', '{pa-s1}');
  if (r->>'confirmed')::int = 1
     and exists (select 1 from bank_accounts where plaid_account_id = 'pa-s1' and user_id = a and plaid_item_id = 'item-p' and subtype = 'credit card' and balance = 41000)
     and not exists (select 1 from bank_accounts where plaid_account_id in ('pa-s2','pa-s3'))
  then results := results || 'PASS only the chosen card is added; the other returned accounts are not'::text; else failures := failures || ('FAIL choose one ' || r::text); end if;
  if (select status from plaid_items where item_id = 'item-p') = 'active' and (select pending_expires_at from plaid_items where item_id = 'item-p') is null
     and (select count(*) from plaid_staged_accounts where item_id = 'item-p') = 0
  then results := results || 'PASS the connection becomes active and the staged list is cleared'::text; else failures := failures || 'FAIL activation'::text; end if;
  begin perform confirm_staged_accounts(a, 'item-p', '{pa-s2}'); failures := failures || 'FAIL second confirm accepted'::text;
  exception when others then get stacked diagnostics st = returned_sqlstate; if st = '22023' then results := results || 'PASS a connection cannot be confirmed twice, so the skipped card cannot sneak in later'::text; else failures := failures || ('FAIL twice ' || st); end if; end;

  -- the books account for the chosen card is a liability; the unchosen ones never get one
  perform seed_chart_of_accounts(a);
  if (select type from accounts where bank_account_id = (select id from bank_accounts where plaid_account_id = 'pa-s1')) = 'liability'
     and (select count(*) from accounts where bank_account_id in (select id from bank_accounts where plaid_account_id in ('pa-s2','pa-s3'))) = 0
  then results := results || 'PASS the chosen card is a liability in the books; unchosen cards have no books account'::text; else failures := failures || 'FAIL books accounts'::text; end if;

  -- existing account untouched
  if (select balance from bank_accounts where id = 'bk-exist') = 11000 and (select plaid_account_id from bank_accounts where id = 'bk-exist') = 'pa-exist'
  then results := results || 'PASS the existing account and its identity are untouched'::text; else failures := failures || 'FAIL existing changed'::text; end if;

  -- ---- cancellation / abandonment ----
  d := discard_pending_item(a, 'item-none');
  if d and not exists (select 1 from plaid_items where item_id = 'item-none')
     and not exists (select 1 from plaid_staged_accounts where item_id = 'item-none')
  then results := results || 'PASS cancelling removes the pending connection, its token and its staged accounts'::text; else failures := failures || 'FAIL cancel'::text; end if;
  d := discard_pending_item(a, 'item-exp');
  if d and not exists (select 1 from plaid_items where item_id = 'item-exp')
  then results := results || 'PASS an expired (abandoned) pending connection can be cleaned up'::text; else failures := failures || 'FAIL abandon cleanup'::text; end if;
  if not discard_pending_item(a, 'item-act') and exists (select 1 from plaid_items where item_id = 'item-act')
     and not discard_pending_item(a, 'item-p') and exists (select 1 from plaid_items where item_id = 'item-p')
  then results := results || 'PASS discard never removes an active connection'::text; else failures := failures || 'FAIL discard active'::text; end if;
  if (select count(*) from bank_accounts where user_id = a) = 2
  then results := results || 'PASS cancellation and cleanup create no accounts'::text; else failures := failures || 'FAIL account count'::text; end if;

  -- ---- signed-in users cannot reach any of it ----
  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  set local role authenticated;
  begin perform 1 from plaid_staged_accounts limit 1; reset role; failures := failures || 'FAIL staged table readable'::text;
  exception when others then reset role; get stacked diagnostics st = returned_sqlstate; if st = '42501' then results := results || 'PASS signed-in users cannot read the staging table'::text; else failures := failures || ('FAIL read ' || st); end if; end;
  set local role authenticated;
  begin perform confirm_staged_accounts(a, 'item-dup', '{pa-exist}'); reset role; failures := failures || 'FAIL confirm callable'::text;
  exception when others then reset role; get stacked diagnostics st = returned_sqlstate; if st = '42501' then results := results || 'PASS signed-in users cannot call confirm_staged_accounts'::text; else failures := failures || ('FAIL call confirm ' || st); end if; end;
  set local role authenticated;
  begin perform discard_pending_item(a, 'item-dup'); reset role; failures := failures || 'FAIL discard callable'::text;
  exception when others then reset role; get stacked diagnostics st = returned_sqlstate; if st = '42501' then results := results || 'PASS signed-in users cannot call discard_pending_item'::text; else failures := failures || ('FAIL call discard ' || st); end if; end;
  set local role anon;
  begin perform 1 from plaid_staged_accounts limit 1; reset role; failures := failures || 'FAIL anon read'::text;
  exception when others then reset role; get stacked diagnostics st = returned_sqlstate; if st = '42501' then results := results || 'PASS anonymous visitors cannot read the staging table'::text; else failures := failures || ('FAIL anon ' || st); end if; end;

  if array_length(failures,1) is null then
    raise exception 'ROLLED BACK - ALL PASS (%): %', array_length(results,1), array_to_string(results,' | ');
  else
    raise exception 'ROLLED BACK - % FAILURES: % || PASSED: %', array_length(failures,1), array_to_string(failures,' | '), array_to_string(results,' | ');
  end if;
end
$test$;
