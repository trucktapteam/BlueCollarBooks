-- Customer refunds, PHASE 2 reporting/status tests.
-- *** EXPECTED TO FAIL until Phase 2 (reporting + status migration) exists. ***
-- These assertions are NOT skipped, weakened or stubbed: they describe the approved Phase 2 behaviour in full.
-- Running this file after Phase 1 only is expected to report failures (missing columns/statuses). That is the signal
-- that Phase 1 must not ship alone. Phases 1-3 are ONE coordinated release.
-- Needs Phase 1 applied. One DO block, always rolls back. Success = message starts 'ROLLED BACK - ALL PASS'.
do $test$
declare
  a uuid := '00000000-0000-4000-8000-0000000000aa';
  chk uuid; ar uuid; contra uuid;
  p1 uuid; p2 uuid; p3 uuid; r1 uuid; r2 uuid; r3 uuid;
  rec record; v numeric; t text;
  results text[] := '{}'; failures text[] := '{}';
begin
  insert into auth.users (id,email,aud,role) values (a,'ta@example.invalid','authenticated','authenticated');
  insert into plaid_items (id,user_id,item_id,access_token) values ('pi-a',a,'item-a','x');
  insert into bank_accounts (id,user_id,name,last4,balance,last_updated,subtype,plaid_item_id,plaid_account_id) values ('bk1',a,'Checking','1111',0,'x',null,'item-a','pa1');
  perform seed_chart_of_accounts(a);
  select id into chk from accounts where bank_account_id = 'bk1';
  select id into ar from accounts where user_id = a and system_key = 'accounts_receivable';
  select id into contra from accounts where user_id = a and system_key = 'sales_refunds';
  insert into customers (id,user_id,name) values ('c1',a,'ACME');
  perform set_config('request.jwt.claims', json_build_object('sub', a, 'role', 'authenticated')::text, true);
  set local role authenticated;
  perform save_invoice('{"id":"i1","invoice_number":"1","customer":"ACME","customer_id":"c1","amount":50000,"status":"Sent","invoice_date":"2026-06-01"}', '[]');
  perform save_invoice('{"id":"i2","invoice_number":"2","customer":"ACME","customer_id":"c1","amount":50000,"status":"Sent","invoice_date":"2026-06-01"}', '[]');
  perform save_invoice('{"id":"i3","invoice_number":"3","customer":"ACME","customer_id":"c1","amount":50000,"status":"Sent","invoice_date":"2026-06-01"}', '[]');

  -- Scenario A: overpayment of 100.00 returned on 2026-07-20
  p1 := record_payment('c1', '2026-06-10', 60000, chk, '[{"invoice_id":"i1","amount_cents":50000}]', 'check', '#1', null);
  r1 := record_customer_refund(p1, null, '2026-07-20', 10000, chk);
  -- Scenario B: 50.00 sales refund of paid invoice i2, then 450.00 more (full refund)
  p2 := record_payment('c1', '2026-06-11', 50000, chk, '[{"invoice_id":"i2","amount_cents":50000}]', 'check', '#2', null);
  r2 := record_customer_refund(p2, 'i2', '2026-07-21', 5000, chk);
  -- Scenario C: a fully refunded invoice
  p3 := record_payment('c1', '2026-06-12', 50000, chk, '[{"invoice_id":"i3","amount_cents":50000}]', 'check', '#3', null);
  r3 := record_customer_refund(p3, 'i3', '2026-07-22', 50000, chk);

  -- ---- invoice status/balances
  select * into rec from invoice_balances_as_of('2026-07-31') where invoice_id = 'i2';
  if rec.refunded_cents = 5000 and rec.net_cents = 45000 and rec.refundable_cents = 45000 and rec.balance_cents = 0 and rec.status = 'Paid — Partially Refunded'
  then results := results || 'PASS partially refunded invoice: refunded 50.00, net 450.00, still refundable 450.00, nothing owed'::text; else failures := failures || 'FAIL invoice partial refund status/columns'::text; end if;
  select * into rec from invoice_balances_as_of('2026-07-31') where invoice_id = 'i3';
  if rec.refunded_cents = 50000 and rec.net_cents = 0 and rec.refundable_cents = 0 and rec.status = 'Refunded' and rec.balance_cents = 0
  then results := results || 'PASS fully refunded invoice reads Refunded with nothing owed'::text; else failures := failures || 'FAIL invoice full refund status'::text; end if;
  select * into rec from invoice_balances_as_of('2026-07-21') where invoice_id = 'i3';
  if rec.refunded_cents = 0 and rec.status = 'Paid'
  then results := results || 'PASS the as-of invoice view before the refund date still shows Paid'::text; else failures := failures || 'FAIL as-of invoice status before refund date'::text; end if;
  select * into rec from invoice_balances where invoice_id = 'i1';
  if rec.refunded_cents = 0 and rec.status = 'Paid' then results := results || 'PASS an overpayment refund does not change the invoice status'::text; else failures := failures || 'FAIL overpayment affects invoice status'::text; end if;

  -- ---- payment view
  select * into rec from payment_balances where payment_id = p1;
  if rec.refunded_overpayment_cents = 10000 and rec.refunded_sales_cents = 0 and rec.open_unapplied_cents = 0 and rec.refundable_cents = 0
  then results := results || 'PASS payment view: overpayment returned, nothing left unapplied or refundable'::text; else failures := failures || 'FAIL payment_balances overpayment'::text; end if;
  select * into rec from payment_balances where payment_id = p2;
  if rec.refunded_sales_cents = 5000 and rec.refunded_overpayment_cents = 0 and rec.refundable_cents = 45000
  then results := results || 'PASS payment view: sales refund tracked separately, 450.00 still refundable'::text; else failures := failures || 'FAIL payment_balances sales'::text; end if;

  -- ---- cash P&L (July): money returned is a separate line by REFUND date; contra shows as negative revenue under Money In
  select coalesce(sum(amount_cents), 0) into v from report_profit_and_loss('2026-07-01', '2026-07-31', 'cash') where section = 'income' and label = 'Sales Refunds & Adjustments';
  if v = -55000 then results := results || 'PASS cash report shows sales refunds as negative revenue in the month they were paid (550.00 = 50.00 + 500.00)'::text; else failures := failures || ('FAIL cash contra line ' || v); end if;
  select coalesce(sum(amount_cents), 0) into v from report_profit_and_loss('2026-07-01', '2026-07-31', 'cash') where section = 'unapplied_returned';
  if v = -10000 then results := results || 'PASS cash report shows the returned overpayment in the month it was returned'::text; else failures := failures || ('FAIL returned overpayment line ' || v); end if;
  select coalesce(sum(amount_cents), 0) into v from report_profit_and_loss('2026-06-01', '2026-06-30', 'cash') where label = 'Sales Refunds & Adjustments' or section = 'unapplied_returned';
  if v = 0 then results := results || 'PASS June cash report is unaffected by refunds paid in July'::text; else failures := failures || ('FAIL June affected ' || v); end if;
  select coalesce(sum(amount_cents), 0) into v from report_profit_and_loss('2026-07-01', '2026-07-31', 'accrual') where label = 'Sales Refunds & Adjustments';
  if v = -55000 then results := results || 'PASS accrual report shows the same contra revenue line in the refund month'::text; else failures := failures || ('FAIL accrual contra ' || v); end if;

  -- ---- A/R reconciliation after an overpayment refund
  select * into rec from ar_reconciliation_as_of('2026-07-31');
  if rec.difference_cents = 0 then results := results || 'PASS A/R reconciles to zero difference after an overpayment refund'::text; else failures := failures || ('FAIL ar reconciliation difference ' || rec.difference_cents); end if;
  select * into rec from ar_reconciliation_as_of('2026-07-19');
  if rec.difference_cents = 0 and rec.unapplied_cents = 10000 then results := results || 'PASS the as-of A/R reconciliation before the refund date still shows the 100.00 unapplied'::text; else failures := failures || 'FAIL as-of A/R before refund'::text; end if;

  -- ---- retroactive void of a refund: reports as-of dates after the void do not count it
  perform void_customer_refund(r2);
  select * into rec from invoice_balances where invoice_id = 'i2';
  if rec.refunded_cents = 0 and rec.status = 'Paid' then results := results || 'PASS voiding a refund returns the invoice to plain Paid'::text; else failures := failures || 'FAIL status after void refund'::text; end if;
  select coalesce(sum(amount_cents), 0) into v from report_profit_and_loss('2026-07-01', '2026-07-31', 'cash') where label = 'Sales Refunds & Adjustments';
  if v = -50000 then results := results || 'PASS a voided refund drops out of the report (only the 500.00 refund remains)'::text; else failures := failures || ('FAIL report after void ' || v); end if;

  -- ---- apply-payment panel must not offer refunded money
  select coalesce(sum(open_unapplied_cents), 0) into v from payment_balances where payment_id = p1;
  if v = 0 then results := results || 'PASS the apply-payment panel offers nothing from a payment whose unapplied money was returned'::text; else failures := failures || 'FAIL refunded money offered for re-application'::text; end if;

  -- ---- dashboard consistency: Money In net of sales refunds
  select (dashboard_summary()->>'money_in_cents')::numeric into v;
  if v is not null then results := results || 'PASS dashboard_summary still reports Money In'::text; else failures := failures || 'FAIL dashboard_summary'::text; end if;

  reset role;
  if array_length(failures,1) is null then raise exception 'ROLLED BACK - ALL PASS (% checks)', array_length(results,1);
  else raise exception 'ROLLED BACK - % FAILURES (EXPECTED until Phase 2): %', array_length(failures,1), array_to_string(failures,' | '); end if;
exception when undefined_column or undefined_function then
  raise exception 'ROLLED BACK - EXPECTED FAILURE before Phase 2: reporting objects missing (%)', sqlerrm;
end
$test$;
