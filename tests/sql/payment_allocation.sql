-- Stage G5b tests: allocate an existing unapplied payment to invoices (explicit, never inferred, capped, tenant-safe).
-- One DO block, always rolls back. Success = message starts 'ROLLED BACK - ALL PASS'.
do $test$
declare
  a uuid := '00000000-0000-4000-8000-0000000000aa';
  b uuid := '00000000-0000-4000-8000-0000000000bb';
  chk uuid; ar uuid; p1 uuid; p2 uuid; pb uuid; n int; je_before int; je_after int; ar_before bigint;
  results text[] := '{}'; failures text[] := '{}';
begin
  execute 'create function pg_temp.sync_invoice_posting(p_invoice_id text) returns uuid language sql security definer as $f$ select public.sync_invoice_posting(p_invoice_id) $f$';
  insert into auth.users (id,email,aud,role) values (a,'ta@example.invalid','authenticated','authenticated'),(b,'tb@example.invalid','authenticated','authenticated');
  insert into customers (id,user_id,name) values ('c1',a,'ACME'),('c2',a,'Other Co'),('cb',b,'B Co');
  insert into bank_accounts (id,user_id,name,last4,balance,last_updated) values ('bk1',a,'Checking','1111',0,'x'),('bkb',b,'B Checking','9999',0,'x');
  perform seed_chart_of_accounts(a); perform seed_chart_of_accounts(b);
  select id into chk from accounts where bank_account_id='bk1';
  select id into ar from accounts where user_id=a and system_key='accounts_receivable';
  execute 'create function pg_temp.bal(p uuid) returns bigint language sql as $f$ select coalesce((select balance_cents from account_balances where account_id = p), 0) $f$';

  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  set local role authenticated;
  perform save_invoice('{"id":"i1","invoice_number":"1001","customer":"ACME","customer_id":"c1","amount":50000,"status":"Sent","invoice_date":"2026-06-01"}', '[]');
  perform save_invoice('{"id":"i2","invoice_number":"1002","customer":"ACME","customer_id":"c1","amount":30000,"status":"Sent","invoice_date":"2026-06-02"}', '[]');
  perform save_invoice('{"id":"i3","invoice_number":"1003","customer":"ACME","customer_id":"c1","amount":20000,"status":"Draft","invoice_date":"2026-06-03"}', '[]');
  perform save_invoice('{"id":"i4","invoice_number":"1004","customer":"Other Co","customer_id":"c2","amount":10000,"status":"Sent","invoice_date":"2026-06-04"}', '[]');
  perform pg_temp.sync_invoice_posting('i1'); perform pg_temp.sync_invoice_posting('i2'); perform pg_temp.sync_invoice_posting('i3'); perform pg_temp.sync_invoice_posting('i4');

  -- a deposit recorded with NO allocation: stays unapplied
  p1 := record_payment('c1', '2026-06-10', 60000, chk, '[]', 'check', '#1', null);
  if (select unapplied_cents from payment_balances where payment_id = p1) = 60000 and (select balance_cents from invoice_balances where invoice_id = 'i1') = 50000
  then results := results || 'PASS a payment recorded with no allocation stays fully unapplied and no invoice is touched'::text; else failures := failures || 'FAIL setup unapplied'::text; end if;

  select count(*) into je_before from journal_entries; ar_before := pg_temp.bal(ar);
  n := apply_payment_to_invoices(p1, '[{"invoice_id":"i1","amount_cents":50000}]');
  if n = 1 and (select balance_cents from invoice_balances where invoice_id = 'i1') = 0 and (select unapplied_cents from payment_balances where payment_id = p1) = 10000
  then results := results || 'PASS explicit allocation pays the chosen invoice and the remainder stays unapplied'::text; else failures := failures || 'FAIL allocate'::text; end if;
  select count(*) into je_after from journal_entries;
  if je_after = je_before and pg_temp.bal(ar) = ar_before
  then results := results || 'PASS allocation is sub-ledger only: no journal entry, A/R balance unchanged'::text; else failures := failures || ('FAIL ledger touched ' || je_before || '/' || je_after); end if;
  if (select count(*) from ar_reconciliation_as_of('2026-12-31') r where r.difference_cents <> 0) = 0
  then results := results || 'PASS A/R still reconciles to the invoice and payment detail'::text; else failures := failures || 'FAIL ar reconcile'::text; end if;
  if exists (select 1 from audit_log where action = 'payment_applications.insert' and actor_id = a)
  then results := results || 'PASS the allocation is in the audit log'::text; else failures := failures || 'FAIL audit allocation'::text; end if;

  begin perform apply_payment_to_invoices(p1, '[{"invoice_id":"i2","amount_cents":10001}]'); failures := failures || 'FAIL over unapplied'::text;
  exception when others then if sqlstate = '23514' then results := results || 'PASS cannot apply more than the payment has left'::text; else failures := failures || ('FAIL over unapplied ' || sqlstate); end if; end;
  begin perform apply_payment_to_invoices(p1, '[{"invoice_id":"i1","amount_cents":1}]'); failures := failures || 'FAIL repeat invoice'::text;
  exception when others then if sqlstate = '23505' then results := results || 'PASS the same payment cannot be applied to the same invoice twice'::text; else failures := failures || ('FAIL repeat ' || sqlstate); end if; end;

  p2 := record_payment('c1', '2026-06-11', 40000, chk, '[]', 'check', '#2', null);
  begin perform apply_payment_to_invoices(p2, '[{"invoice_id":"i2","amount_cents":30001}]'); failures := failures || 'FAIL over invoice'::text;
  exception when others then if sqlstate = '23514' then results := results || 'PASS cannot apply more than the invoice balance'::text; else failures := failures || ('FAIL over invoice ' || sqlstate); end if; end;
  begin perform apply_payment_to_invoices(p2, '[{"invoice_id":"i4","amount_cents":100}]'); failures := failures || 'FAIL other customer'::text;
  exception when others then if sqlstate = '23514' then results := results || 'PASS cannot apply to another customer''s invoice'::text; else failures := failures || ('FAIL other customer ' || sqlstate); end if; end;
  begin perform apply_payment_to_invoices(p2, '[{"invoice_id":"i3","amount_cents":100}]'); failures := failures || 'FAIL draft'::text;
  exception when others then if sqlstate = '23514' then results := results || 'PASS cannot apply to an invoice that is not sent (posted) yet'::text; else failures := failures || ('FAIL draft ' || sqlstate); end if; end;
  begin perform apply_payment_to_invoices(p2, '[{"invoice_id":"i2","amount_cents":100},{"invoice_id":"i2","amount_cents":100}]'); failures := failures || 'FAIL dup in request'::text;
  exception when others then if sqlstate = '23505' then results := results || 'PASS an invoice can appear only once per request'::text; else failures := failures || ('FAIL dup ' || sqlstate); end if; end;
  begin perform apply_payment_to_invoices(p2, '[{"invoice_id":"i2","amount_cents":0}]'); failures := failures || 'FAIL zero'::text;
  exception when others then if sqlstate = '23514' then results := results || 'PASS zero or negative amounts are refused'::text; else failures := failures || ('FAIL zero ' || sqlstate); end if; end;
  begin perform apply_payment_to_invoices(p2, '[]'); failures := failures || 'FAIL empty'::text;
  exception when others then if sqlstate = '22023' then results := results || 'PASS an empty request is refused (nothing is guessed)'::text; else failures := failures || ('FAIL empty ' || sqlstate); end if; end;
  begin perform apply_payment_to_invoices(p2, '[{"invoice_id":"nope","amount_cents":100}]'); failures := failures || 'FAIL unknown invoice'::text;
  exception when others then if sqlstate = 'P0002' then results := results || 'PASS an unknown invoice is refused'::text; else failures := failures || ('FAIL unknown ' || sqlstate); end if; end;
  if (select count(*) from payment_applications where payment_id = p2) = 0
  then results := results || 'PASS every refused request left nothing behind'::text; else failures := failures || 'FAIL partial writes'::text; end if;

  perform void_payment(p2);
  begin perform apply_payment_to_invoices(p2, '[{"invoice_id":"i2","amount_cents":100}]'); failures := failures || 'FAIL voided payment'::text;
  exception when others then if sqlstate = '23514' then results := results || 'PASS a voided payment cannot be allocated'::text; else failures := failures || ('FAIL voided ' || sqlstate); end if; end;

  -- tenant isolation
  reset role;
  perform set_config('request.jwt.claims', json_build_object('sub', b, 'role', 'authenticated')::text, true);
  set local role authenticated;
  begin perform apply_payment_to_invoices(p1, '[{"invoice_id":"i2","amount_cents":100}]'); failures := failures || 'FAIL B allocated A payment'::text;
  exception when others then if sqlstate = 'P0002' then results := results || 'PASS B cannot allocate A''s payment'::text; else failures := failures || ('FAIL B ' || sqlstate); end if; end;
  reset role;
  perform set_config('request.jwt.claims', '{"role":"anon"}', true);
  set local role anon;
  begin perform apply_payment_to_invoices(p1, '[]'); failures := failures || 'FAIL anon'::text;
  exception when insufficient_privilege then results := results || 'PASS anon cannot call the allocation function'::text; end;
  reset role;

  if array_length(failures,1) is null then
    raise exception 'ROLLED BACK - ALL PASS (% checks)', array_length(results,1);
  else
    raise exception 'ROLLED BACK - % FAILURES: %', array_length(failures,1), array_to_string(failures,' | ');
  end if;
end
$test$;
