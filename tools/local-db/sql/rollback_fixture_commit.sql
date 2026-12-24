-- Used ONLY by the rollback test (run-tests.mjs --stage rollback) on the local test database. Unlike every other suite this
-- COMMITS synthetic data (one user, one payment, one customer refund) so the test can prove the rollback script refuses to
-- run once a refund exists. Reset the database afterwards (3-Reset-Database.bat).
do $fx$
declare u uuid := '00000000-0000-4000-8000-0000000000f1'; chk uuid; pid uuid;
begin
  insert into auth.users (id, email, aud, role) values (u, 'rollback-fixture@example.invalid', 'authenticated', 'authenticated');
  insert into plaid_items (id, user_id, item_id, access_token) values ('pi-rb', u, 'item-rb', 'x');
  insert into bank_accounts (id, user_id, name, last4, balance, last_updated, subtype, plaid_item_id, plaid_account_id)
    values ('bk-rb', u, 'Checking', '1111', 0, 'x', 'checking', 'item-rb', 'pa-rb');
  perform seed_chart_of_accounts(u);
  select id into chk from accounts where bank_account_id = 'bk-rb';
  insert into customers (id, user_id, name) values ('c-rb', u, 'Rollback Fixture Co');
  perform set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true);
  set local role authenticated;
  pid := record_payment('c-rb', '2026-06-10', 20000, chk, '[]'::jsonb, 'check', '#rb', null);
  perform record_customer_refund(pid, null, '2026-06-20', 5000, chk, 'fixture refund');
  reset role;
end $fx$;
