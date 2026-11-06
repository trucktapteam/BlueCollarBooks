-- Stage G5a tests: bank transactions dated on/before the starting-balance date are "earlier" (hidden from review,
-- kept, and recoverable). One DO block, always rolls back. Success = message starts 'ROLLED BACK - ALL PASS'.
do $test$
declare
  a uuid := '00000000-0000-4000-8000-0000000000aa';
  b uuid := '00000000-0000-4000-8000-0000000000bb';
  chk uuid; chkb uuid; n int;
  results text[] := '{}'; failures text[] := '{}';
begin
  insert into auth.users (id,email,aud,role) values (a,'ta@example.invalid','authenticated','authenticated'),(b,'tb@example.invalid','authenticated','authenticated');
  insert into plaid_items (id,user_id,item_id,access_token) values ('pi-a',a,'item-a','x'),('pi-b',b,'item-b','x');
  insert into bank_accounts (id,user_id,name,last4,balance,last_updated,subtype,plaid_item_id,plaid_account_id) values
    ('bk1',a,'Checking','1111',0,'x',null,'item-a','pa1'),('bkb',b,'B Checking','9999',0,'x',null,'item-b','pb1');
  insert into expense_categories (user_id,name) values (a,'Fuel');
  perform seed_chart_of_accounts(a); perform seed_chart_of_accounts(b);
  select id into chk from accounts where bank_account_id='bk1'; select id into chkb from accounts where bank_account_id='bkb';
  insert into plaid_transactions (id,user_id,plaid_item_id,plaid_account_id,date,name,amount,pending) values
    ('e1',a,'item-a','pa1','2026-05-30','Old thing',1000,false),
    ('e2',a,'item-a','pa1','2026-05-31','Start day thing',2000,false),
    ('e3',a,'item-a','pa1','2026-06-01','New thing',3000,false),
    ('eb',b,'item-b','pb1','2026-05-30','B old',500,false);

  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  set local role authenticated;

  if (select count(*) from bank_feed where before_start) = 0 and (select count(*) from bank_feed where state = 'needs_review') = 3
  then results := results || 'PASS with no starting balance set nothing is hidden'::text; else failures := failures || 'FAIL before opening'::text; end if;

  perform set_opening_balance(chk, 50000, '2026-05-31');
  if (select array_agg(id order by id) from bank_feed where before_start) = array['e1','e2']
  then results := results || 'PASS transactions on or before the starting-balance date are marked earlier (and later ones are not)'::text; else failures := failures || ('FAIL before_start ' || (select string_agg(id || ':' || before_start, ',') from bank_feed)); end if;

  if (select count(*) from plaid_transactions where user_id = a) = 3 and (select count(*) from bank_feed where user_id = a) = 3
  then results := results || 'PASS nothing is deleted: earlier transactions are still in the feed'::text; else failures := failures || 'FAIL earlier deleted'::text; end if;

  perform put_in_review('e1');
  if (select not before_start from bank_feed where id = 'e1') and (select before_start from bank_feed where id = 'e2')
  then results := results || 'PASS "put in review anyway" releases only that transaction'::text; else failures := failures || 'FAIL put_in_review'::text; end if;
  if exists (select 1 from audit_log where action = 'bank_transactions.put_in_review' and entity_id = 'e1' and actor_id = a)
  then results := results || 'PASS releasing an earlier transaction is audited'::text; else failures := failures || 'FAIL audit put_in_review'::text; end if;

  -- an earlier transaction can still be recorded deliberately once released (books stay correct)
  perform resolve_bank_transaction('e1', 'expense', '{"category":"Fuel"}'::jsonb);
  if (select state from bank_feed where id = 'e1') = 'recorded' then results := results || 'PASS a released earlier transaction can be recorded normally'::text; else failures := failures || 'FAIL record released'::text; end if;

  -- moving the starting-balance date later hides more; earlier shows more (derived, not stored)
  perform set_opening_balance(chk, 50000, '2026-06-01');
  if (select count(*) from bank_feed where before_start) = 2 then results := results || 'PASS the earlier list follows the starting-balance date'::text; else failures := failures || 'FAIL moved start'::text; end if;

  begin perform put_in_review('eb'); failures := failures || 'FAIL released B transaction'::text;
  exception when others then if sqlstate = 'P0002' then results := results || 'PASS cannot release someone else''s transaction'::text; else failures := failures || ('FAIL cross-tenant ' || sqlstate); end if; end;
  begin perform put_in_review('nope'); failures := failures || 'FAIL unknown id'::text;
  exception when others then if sqlstate = 'P0002' then results := results || 'PASS an unknown transaction is refused'::text; else failures := failures || ('FAIL unknown ' || sqlstate); end if; end;

  perform set_config('request.jwt.claims', json_build_object('sub', b, 'role', 'authenticated')::text, true);
  if (select count(*) from bank_feed) = 1 and (select count(*) from bank_feed where id like 'e%' and id <> 'eb') = 0
  then results := results || 'PASS B sees only B''s feed (view runs with the caller''s rights)'::text; else failures := failures || 'FAIL B feed isolation'::text; end if;
  reset role;
  perform set_config('request.jwt.claims', '{"role":"anon"}', true);
  set local role anon;
  begin perform put_in_review('e2'); failures := failures || 'FAIL anon released'::text;
  exception when insufficient_privilege then results := results || 'PASS anon cannot call put_in_review'::text; end;
  begin perform 1 from bank_feed; failures := failures || 'FAIL anon read feed'::text;
  exception when insufficient_privilege then results := results || 'PASS anon cannot read the feed'::text; end;
  reset role;

  if array_length(failures,1) is null then
    raise exception 'ROLLED BACK - ALL PASS (% checks)', array_length(results,1);
  else
    raise exception 'ROLLED BACK - % FAILURES: %', array_length(failures,1), array_to_string(failures,' | ');
  end if;
end
$test$;
