-- Used ONLY by the rollback test (run-tests.mjs --stage rollback) on the local test database. It COMMITS (unlike every other suite) two synthetic,
-- fully seeded users WITH Phase 1 allocation history, so the test can prove what a rollback and a re-apply do to real-looking data:
--   user ...f2 : normal chart of accounts (gets the sales_refunds system account); history = one modified and two deleted allocations
--   user ...f3 : owns a user-created EXPENSE account named "Sales Refunds & Adjustments" before seeding (name collision, so the system account
--                is created as "Sales Refunds & Adjustments (system)"); history = one modified allocation
-- The runner removes both users again (bank accounts, then Plaid items, then users) when it is done with them.
do $fx$
declare
  r1 uuid := '00000000-0000-4000-8000-0000000000f2';
  r2 uuid := '00000000-0000-4000-8000-0000000000f3';
  u uuid; n int := 0; pfx text; chk uuid; cust text; i1 text; i2 text; i3 text; p1 uuid; p2 uuid;
begin
  foreach u in array array[r1, r2] loop
    n := n + 1; pfx := 'rb' || n; cust := 'c-' || pfx; i1 := pfx || '-i1'; i2 := pfx || '-i2'; i3 := pfx || '-i3';
    insert into auth.users (id, email, aud, role) values (u, 'rollback-seeded-' || n || '@example.invalid', 'authenticated', 'authenticated');
    insert into plaid_items (id, user_id, item_id, access_token) values ('pi-' || pfx, u, 'item-' || pfx, 'x');
    insert into bank_accounts (id, user_id, name, last4, balance, last_updated, subtype, plaid_item_id, plaid_account_id)
      values ('bk-' || pfx, u, 'Checking', '1111', 0, 'x', 'checking', 'item-' || pfx, 'pa-' || pfx);
    if u = r2 then insert into accounts (user_id, name, type) values (r2, 'Sales Refunds & Adjustments', 'expense'); end if;
    perform seed_chart_of_accounts(u);
    select id into chk from accounts where user_id = u and bank_account_id = 'bk-' || pfx;
    insert into customers (id, user_id, name) values (cust, u, 'Rollback Seeded Co ' || n);

    perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true);
    set local role authenticated;
    perform save_invoice(jsonb_build_object('id', i1, 'invoice_number', 'RB' || n || '-1', 'customer', 'Rollback Seeded Co', 'customer_id', cust, 'amount', 50000, 'status', 'Sent', 'invoice_date', '2026-06-01'), '[]'::jsonb);
    perform save_invoice(jsonb_build_object('id', i2, 'invoice_number', 'RB' || n || '-2', 'customer', 'Rollback Seeded Co', 'customer_id', cust, 'amount', 30000, 'status', 'Sent', 'invoice_date', '2026-06-02'), '[]'::jsonb);
    p1 := record_payment(cust, '2026-06-10', 80000, chk,
            jsonb_build_array(jsonb_build_object('invoice_id', i1, 'amount_cents', 50000), jsonb_build_object('invoice_id', i2, 'amount_cents', 30000)), 'check', '#1', null);
    if u = r1 then
      -- i1 50,000 -> 40,000 (modified) and i2 dropped (deleted): two history rows
      perform update_payment(p1, cust, '2026-06-10', 80000, chk, jsonb_build_array(jsonb_build_object('invoice_id', i1, 'amount_cents', 40000)), 'check', '#1', null);
      -- a second payment that is voided (deleted): a third history row
      perform save_invoice(jsonb_build_object('id', i3, 'invoice_number', 'RB' || n || '-3', 'customer', 'Rollback Seeded Co', 'customer_id', cust, 'amount', 10000, 'status', 'Sent', 'invoice_date', '2026-06-03'), '[]'::jsonb);
      p2 := record_payment(cust, '2026-06-11', 10000, chk, jsonb_build_array(jsonb_build_object('invoice_id', i3, 'amount_cents', 10000)), 'check', '#2', null);
      perform void_payment(p2);
    else
      -- i1 50,000 -> 45,000 (modified) and i2 stays: one history row
      perform update_payment(p1, cust, '2026-06-10', 80000, chk,
              jsonb_build_array(jsonb_build_object('invoice_id', i1, 'amount_cents', 45000), jsonb_build_object('invoice_id', i2, 'amount_cents', 30000)), 'check', '#1', null);
    end if;
    reset role;
  end loop;
end $fx$;
