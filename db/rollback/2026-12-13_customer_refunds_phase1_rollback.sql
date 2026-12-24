-- ROLLBACK for db/migrations/2026-12-13_customer_refunds_phase1.sql. DO NOT RUN unless the migration was applied and must be undone.
--
-- (The unused Phase 1 system accounts are removed under a transaction-scoped, narrowly limited exception to accounts_guard(); see sections 0b and 6b.)
-- Safe ONLY while no customer refund has ever been recorded (customer_refunds empty, no bank_matches row pointing at one).
-- After the first refund exists the history cannot be removed without destroying accounting records: void every refund
-- (reversal entries stay in the ledger) and FIX FORWARD instead. This script refuses to run in that case.
--
-- It deliberately KEEPS, exactly as Phase 1 created them: the table payment_application_history (rows, row security, policy, grants,
-- indexes), its triggers payment_application_history_append_only (row level) and payment_application_history_no_truncate (TRUNCATE guard), the
-- functions _tg_history_append_only() and _tg_history_no_truncate() (with their restricted privileges) and the column payment_applications.valid_from. They are audit data. Historical rows therefore stay protected (owner and
-- service_role updates, deletes and TRUNCATE are refused; they are removed only when their user is deleted), but NEW allocation changes are not
-- captured after a rollback: the restored pre-Phase-1 functions do not write history. Re-applying the migration resumes capturing.
-- The migration accepts these retained structures only if they are exactly what it would create (section 3 of the migration).
-- Prior definitions below were captured from the live database on 2026-12-13 (functions) and from
-- db/migrations/2026-12-12_interest_income.sql (views, resolve/undo/match functions). Before applying the Phase 1 migration,
-- re-capture the live definitions (pg_get_functiondef / pg_get_viewdef) and diff them against this file.
-- After running: re-run every SQL suite and re-assert security_invoker on the three views (done at the end of this script).

-- 0a. Locks and time limit, taken before any check. The whole script is ONE transaction: it either completes or changes nothing.
-- * lock_timeout (transaction-local, default 5 s, override for tests with: set bcb.rollback_lock_timeout = '30s'): if any lock cannot be had in time the script fails with
--   55P03 and everything rolls back, instead of waiting indefinitely behind application traffic.
-- * customer_refunds ACCESS EXCLUSIVE first: waits for any in-flight refund transaction to finish and blocks new ones, so the "no refund exists" checks below cannot be
--   overtaken by an uncommitted refund that commits just before the table is dropped. (The refund code path takes customer_refunds before accounts; this script uses the same order.)
-- * accounts SHARE ROW EXCLUSIVE next: waits for in-flight account writers (for example a seeding call) to commit, so the checks below see their rows, and blocks new account
--   inserts, updates and deletes until this transaction ends. Reads, and foreign-key checks from other tables, continue.
-- LOCK ORDER and deadlocks: any session that holds a lock this script waits for, and waits for one it holds, is a deadlock; PostgreSQL detects it (after deadlock_timeout)
-- and cancels one participant, or lock_timeout fires first. Either way this script fails atomically. Run during a quiet period (see 0c).
do $rollback_timeout$
begin
  perform set_config('lock_timeout', coalesce(nullif(current_setting('bcb.rollback_lock_timeout', true), ''), '5s'), true);
end $rollback_timeout$;
lock table public.customer_refunds in access exclusive mode;
lock table public.accounts in share row exclusive mode;

do $rollback_preflight$
begin
  if exists (select 1 from public.customer_refunds) then
    raise exception 'rollback refused: customer_refunds is not empty. Void the refunds and fix forward instead.';
  end if;
  if exists (select 1 from public.bank_matches where customer_refund_id is not null) then
    raise exception 'rollback refused: bank_matches still references customer refunds. Fix forward instead.';
  end if;
  if exists (select 1 from public.journal_entries where source_type = 'customer_refund') then
    raise exception 'rollback refused: customer_refund journal entries exist. Fix forward instead.';
  end if;
end $rollback_preflight$;

-- 0b. System accounts. Phase 1 created one account per user with system_key = 'sales_refunds'. It is removed below ONLY if nothing references it.
-- LOCKING: the rows are locked FOR UPDATE here and the lock is held until this transaction ends. Every insert into a table with a foreign key to
-- accounts (journal_lines, payments, transfers, loans, ...) first takes FOR KEY SHARE on the account row, which conflicts with FOR UPDATE: a concurrent writer
-- either already holds that lock (we wait for it, then the checks below see its committed row and refuse) or waits until this transaction ends. So no
-- reference can appear between the eligibility checks and the delete. (None of the foreign keys to accounts is deferrable, so the lock is taken at insert time.)
-- Everything is re-checked under the same lock immediately before the delete (section 6b).
do $rollback_accounts_preflight$
declare ids uuid[]; r record; hit boolean; src text; def text; sig text;
begin
  select p.prosrc, pg_get_functiondef(p.oid) into src, def from pg_proc p
   where p.pronamespace = 'public'::regnamespace and p.proname = 'accounts_guard' and pg_get_function_identity_arguments(p.oid) = '';
  if src is null or md5(replace(src, E'\r', '')) <> '562d28a0fbbc19d2cfae70a5df9f4055' then
    raise exception 'rollback refused: public.accounts_guard() is not the baseline definition this script was written against; review the script before using it';
  end if;

  perform 1 from public.accounts where system_key = 'sales_refunds' order by id for update;      -- lock first ...
  select coalesce(array_agg(id), '{}'::uuid[]) into ids from public.accounts where system_key = 'sales_refunds';   -- ... then read (a new snapshot)

  if exists (select 1 from public.journal_lines l where l.account_id = any(ids)) then
    raise exception 'rollback refused: a sales_refunds system account has journal activity. Fix forward instead.';
  end if;
  for r in
    select c.conrelid::regclass::text as tbl, a.attname::text as col
      from pg_constraint c
      join pg_attribute a on a.attrelid = c.conrelid
       and a.attnum = c.conkey[array_position(c.confkey, (select x.attnum from pg_attribute x where x.attrelid = 'public.accounts'::regclass and x.attname = 'id'))]
     where c.contype = 'f' and c.confrelid = 'public.accounts'::regclass
  loop
    execute format('select exists (select 1 from %s t where t.%I = any($1))', r.tbl, r.col) into hit using ids;
    if hit then
      raise exception 'rollback refused: a Phase 1 sales_refunds system account is referenced by %.% (accounting activity or history exists). Fix forward instead.', r.tbl, r.col;
    end if;
  end loop;
  -- remember the guard exactly as it is now (definition, owner, security attributes, settings, privileges) so it can be restored and verified
  select concat_ws('|', p.proowner::regrole::text, p.prosecdef::text, p.provolatile::text, p.proleakproof::text, p.proparallel::text, coalesce(p.proconfig::text, ''), coalesce(p.proacl::text, ''), md5(pg_get_functiondef(p.oid)))
    into sig from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = 'accounts_guard' and pg_get_function_identity_arguments(p.oid) = '';
  perform set_config('bcb.rollback_guard_def', def, true);
  perform set_config('bcb.rollback_guard_sig', sig, true);
end $rollback_accounts_preflight$;

-- 1. triggers added by Phase 1
drop trigger if exists payments_0_refund_guard on public.payments;
drop trigger if exists payments_0_refund_check on public.payments;
drop trigger if exists payment_applications_0_guard on public.payment_applications;
drop trigger if exists payment_applications_1_history on public.payment_applications;
drop trigger if exists payment_applications_0_refund_check on public.payment_applications;
-- (the append-only trigger and the TRUNCATE guard trigger on payment_application_history are KEPT: history stays protected)
drop trigger if exists invoices_0_refund_guard on public.invoices;
drop trigger if exists invoices_0_refund_check on public.invoices;

-- 2. restore previous versions of replaced functions (the views and functions that mention customer_refund_id come before the column drop)
create or replace function public._category_name_reserved(p_user uuid, p_name text)
 returns boolean language sql stable security definer set search_path to 'public','pg_temp' as $$
  select lower(btrim(p_name)) in ('accounts receivable', 'equipment', 'owner contributions', 'owner draws', 'opening balance equity',
                                  'income', 'interest income', 'interest expense', 'uncategorized expense')
      or lower(btrim(p_name)) like 'loan - %'
      or exists (select 1 from public.accounts a where a.user_id = p_user and lower(a.name) = lower(btrim(p_name)) and a.type <> 'expense')
$$;

create or replace function public.seed_chart_of_accounts(p_user uuid)
 returns void language plpgsql security definer set search_path to 'public','pg_temp' as $function$
begin
  perform pg_advisory_xact_lock(hashtextextended('coa:' || p_user::text, 0));

  insert into public.accounts (user_id, name, type, system_key) values
    (p_user, 'Accounts Receivable',     'asset',     'accounts_receivable'),
    (p_user, 'Equipment',               'asset',     'equipment'),
    (p_user, 'Owner Contributions',     'equity',    'owner_contributions'),
    (p_user, 'Owner Draws',             'equity',    'owner_draws'),
    (p_user, 'Opening Balance Equity',  'equity',    'opening_balance_equity'),
    (p_user, 'Income',                  'income',    'income'),
    (p_user, 'Interest Income',         'income',    'interest_income'),
    (p_user, 'Interest Expense',        'expense',   'interest_expense'),
    (p_user, 'Uncategorized Expense',   'expense',   'uncategorized_expense')
  on conflict do nothing;

  insert into public.accounts (user_id, name, type)
  select p_user, btrim(c.name), 'expense'
  from public.expense_categories c
  where c.user_id = p_user and length(btrim(c.name)) > 0
  on conflict do nothing;

  insert into public.accounts (user_id, name, type, bank_account_id)
  select p_user,
         case when exists (select 1 from public.accounts x where x.user_id = p_user and lower(x.name) = lower(
                 b.name || case when coalesce(b.last4,'') <> '' then ' (' || b.last4 || ')' else '' end))
              then b.name || ' (' || substr(b.id, 1, 6) || ')'
              else b.name || case when coalesce(b.last4,'') <> '' then ' (' || b.last4 || ')' else '' end end,
         case when lower(coalesce(b.subtype,'')) in ('credit card','credit') then 'liability' else 'asset' end,
         b.id
  from public.bank_accounts b
  where b.user_id = p_user
    and not exists (select 1 from public.accounts a where a.bank_account_id = b.id)
  on conflict do nothing;
end $function$;

create or replace function public._tg_entry_source_check()
 returns trigger language plpgsql security definer set search_path to 'public','pg_temp' as $function$
begin
  if new.source_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then return null; end if;
  case new.source_type
    when 'payment'            then perform public._check_payment(new.source_id::uuid);
    when 'transfer'           then perform public._check_transfer(new.source_id::uuid);
    when 'owner_draw'         then perform public._check_owner_txn(new.source_id::uuid);
    when 'owner_contribution' then perform public._check_owner_txn(new.source_id::uuid);
    when 'loan'               then perform public._check_loan(new.source_id::uuid);
    when 'loan_payment'       then perform public._check_loan_payment(new.source_id::uuid);
    when 'equipment'          then perform public._check_fixed_asset(new.source_id::uuid);
    when 'refund'             then perform public._check_refund(new.source_id::uuid);
    when 'interest'           then perform public._check_interest(new.source_id::uuid);
    else null;
  end case;
  return null;
end $function$;

create or replace function public._set_payment_applications(p_user uuid, p_payment uuid, p_apps jsonb)
 returns void language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare p public.payments; a jsonb; inv public.invoices; total bigint := 0; amt bigint; other bigint; ids text[];
begin
  select * into p from public.payments where id = p_payment and user_id = p_user;
  if jsonb_typeof(coalesce(p_apps, '[]'::jsonb)) <> 'array' then raise exception 'applications must be an array' using errcode = '22023'; end if;
  ids := array(select distinct x->>'invoice_id' from jsonb_array_elements(coalesce(p_apps, '[]'::jsonb)) x order by 1);
  if coalesce(array_length(ids, 1), 0) <> jsonb_array_length(coalesce(p_apps, '[]'::jsonb)) then
    raise exception 'an invoice can appear only once per payment' using errcode = '23505';
  end if;
  -- lock invoices in a stable order so concurrent payments cannot over-apply
  perform pg_advisory_xact_lock(hashtextextended(p_user::text || '|invoice-apps|' || i, 2)) from unnest(ids) i;
  delete from public.payment_applications where payment_id = p.id;
  for a in select * from jsonb_array_elements(coalesce(p_apps, '[]'::jsonb)) loop
    amt := (a->>'amount_cents')::bigint;
    if amt is null or amt <= 0 then raise exception 'each application needs an amount greater than zero' using errcode = '23514'; end if;
    select * into inv from public.invoices where id = a->>'invoice_id' and user_id = p_user;
    if not found then raise exception 'invoice not found' using errcode = 'P0002'; end if;
    if public._active_entry(p_user, 'invoice', inv.id) is null then
      raise exception 'invoice % has not been sent (posted) yet, so it cannot receive a payment', inv.invoice_number using errcode = '23514';
    end if;
    if p.customer_id is not null and inv.customer_id is distinct from p.customer_id then
      raise exception 'invoice % belongs to a different customer than this payment', inv.invoice_number using errcode = '23514';
    end if;
    select coalesce(sum(amount_cents), 0) into other from public.payment_applications where invoice_id = inv.id;
    if other + amt > inv.amount then
      raise exception 'applying % to invoice % would exceed its remaining balance (%)', amt, inv.invoice_number, inv.amount - other using errcode = '23514';
    end if;
    total := total + amt;
    if total > p.amount_cents then raise exception 'applications exceed the payment amount' using errcode = '23514'; end if;
    insert into public.payment_applications (user_id, payment_id, invoice_id, amount_cents) values (p_user, p.id, inv.id, amt);
  end loop;
end $function$;

create or replace function public.update_payment(p_payment_id uuid, p_customer_id text, p_payment_date date, p_amount_cents bigint, p_deposit_account_id uuid, p_applications jsonb default '[]'::jsonb, p_method text default null, p_reference text default null, p_notes text default null)
 returns uuid language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare u uuid := auth.uid(); p public.payments;
begin
  if u is null then raise exception 'not signed in' using errcode = '28000'; end if;
  select * into p from public.payments where id = p_payment_id and user_id = u for update;
  if not found then raise exception 'payment not found' using errcode = 'P0002'; end if;
  if p.voided_at is not null then raise exception 'a voided payment cannot be edited' using errcode = '23514'; end if;
  if p_amount_cents is null or p_amount_cents <= 0 then raise exception 'payment amount must be greater than zero' using errcode = '23514'; end if;
  if p_payment_date is null then raise exception 'payment needs a date' using errcode = '23514'; end if;
  if p_customer_id is not null and not exists (select 1 from public.customers where id = p_customer_id and user_id = u) then
    raise exception 'customer not found' using errcode = 'P0002';
  end if;
  perform public._validate_deposit_account(u, p_deposit_account_id);
  update public.payments set customer_id = p_customer_id, payment_date = p_payment_date, amount_cents = p_amount_cents,
    deposit_account_id = p_deposit_account_id, method = p_method, reference = p_reference, notes = p_notes where id = p.id;
  perform public._set_payment_applications(u, p.id, p_applications);
  perform public._sync_payment_posting(u, p.id);
  return p.id;
end $function$;

create or replace function public.void_payment(p_payment_id uuid)
 returns void language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare u uuid := auth.uid(); p public.payments;
begin
  if u is null then raise exception 'not signed in' using errcode = '28000'; end if;
  select * into p from public.payments where id = p_payment_id and user_id = u for update;
  if not found then raise exception 'payment not found' using errcode = 'P0002'; end if;
  if p.voided_at is not null then return; end if;
  delete from public.payment_applications where payment_id = p.id;
  update public.payments set voided_at = now() where id = p.id;
  perform public._sync_payment_posting(u, p.id);
end $function$;

create or replace function public.apply_payment_to_invoices(p_payment uuid, p_applications jsonb)
 returns integer language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare
  u uuid := (select auth.uid());
  p public.payments;
  a jsonb; inv public.invoices; amt bigint; other bigint; ids text[]; unapplied bigint; added bigint := 0; n int := 0;
begin
  if u is null then raise exception 'not signed in' using errcode = '28000'; end if;
  if jsonb_typeof(coalesce(p_applications, 'null'::jsonb)) <> 'array' or jsonb_array_length(p_applications) = 0 then
    raise exception 'choose at least one invoice and an amount' using errcode = '22023';
  end if;

  select * into p from public.payments where id = p_payment and user_id = u;
  if not found then raise exception 'payment not found' using errcode = 'P0002'; end if;
  if p.voided_at is not null then raise exception 'this payment was voided' using errcode = '23514'; end if;

  ids := array(select distinct x->>'invoice_id' from jsonb_array_elements(p_applications) x order by 1);
  if coalesce(array_length(ids, 1), 0) <> jsonb_array_length(p_applications) then
    raise exception 'an invoice can appear only once' using errcode = '23505';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(u::text || '|invoice-apps|' || i, 2)) from unnest(ids) i;
  perform pg_advisory_xact_lock(hashtextextended(u::text || '|payment-apps|' || p.id::text, 2));

  select p.amount_cents - coalesce(sum(amount_cents), 0) into unapplied from public.payment_applications where payment_id = p.id;

  for a in select * from jsonb_array_elements(p_applications) loop
    begin amt := (a->>'amount_cents')::bigint; exception when others then amt := null; end;
    if amt is null or amt <= 0 then raise exception 'each invoice needs an amount greater than zero' using errcode = '23514'; end if;
    select * into inv from public.invoices where id = a->>'invoice_id' and user_id = u;
    if not found then raise exception 'invoice not found' using errcode = 'P0002'; end if;
    if exists (select 1 from public.payment_applications where payment_id = p.id and invoice_id = inv.id) then
      raise exception 'this payment is already applied to invoice %', inv.invoice_number using errcode = '23505';
    end if;
    if public._active_entry(u, 'invoice', inv.id) is null then
      raise exception 'invoice % has not been sent (posted) yet, so it cannot receive a payment', inv.invoice_number using errcode = '23514';
    end if;
    if p.customer_id is null or inv.customer_id is distinct from p.customer_id then
      raise exception 'invoice % does not belong to this payment''s customer', inv.invoice_number using errcode = '23514';
    end if;
    select coalesce(sum(amount_cents), 0) into other from public.payment_applications where invoice_id = inv.id;
    if other + amt > inv.amount then
      raise exception 'applying % to invoice % would exceed its remaining balance (%)', amt, inv.invoice_number, inv.amount - other using errcode = '23514';
    end if;
    added := added + amt;
    if added > unapplied then raise exception 'that is more than the % still unapplied on this payment', unapplied using errcode = '23514'; end if;
    insert into public.payment_applications (user_id, payment_id, invoice_id, amount_cents) values (u, p.id, inv.id, amt);
    n := n + 1;
  end loop;
  return n;
end $function$;

create or replace function public._link_bank(p_user uuid, p_txn text, p_kind text, p_target text, p_side text, p_created boolean)
 returns uuid language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare mid uuid; prob text;
begin
  begin
    insert into public.bank_matches (user_id, plaid_transaction_id, kind, side, created_event, expense_id, payment_id, owner_transaction_id, transfer_id, loan_id, loan_payment_id, refund_id, interest_id)
    values (p_user, p_txn, p_kind, p_side, p_created,
      case when p_kind = 'expense' then p_target end,
      case when p_kind = 'payment' then p_target::uuid end,
      case when p_kind in ('owner_draw', 'owner_contribution') then p_target::uuid end,
      case when p_kind = 'transfer' then p_target::uuid end,
      case when p_kind = 'loan_received' then p_target::uuid end,
      case when p_kind = 'loan_payment' then p_target::uuid end,
      case when p_kind = 'refund' then p_target::uuid end,
      case when p_kind = 'interest' then p_target::uuid end)
    returning id into mid;
  exception
    when foreign_key_violation then raise exception 'that recorded item was not found' using errcode = 'P0002';
    when unique_violation then raise exception 'that bank transaction or that recorded item is already linked' using errcode = '23505';
    when invalid_text_representation then raise exception 'that recorded item was not found' using errcode = 'P0002';
  end;
  prob := public._match_problem((select b from public.bank_matches b where b.id = mid));
  if prob is not null then raise exception 'These do not match: %.', prob using errcode = '23514'; end if;
  return mid;
end $function$;

create or replace function public._match_problem(m bank_matches)
 returns text language plpgsql stable security definer set search_path to 'public','pg_temp' as $function$
declare
  t public.plaid_transactions; acct uuid; amt bigint;
  e_acct uuid; e_amt bigint; e_sign int; e_void boolean := false;
  x public.expenses; py public.payments; ow public.owner_transactions; tr public.transfers; ln public.loans; lp public.loan_payments; rf public.refunds; bi public.bank_interest;
begin
  select * into t from public.plaid_transactions where id = m.plaid_transaction_id and user_id = m.user_id;
  if not found then return 'the bank transaction does not exist'; end if;
  if t.status <> 'active' then return 'the bank transaction is no longer in your bank feed'; end if;
  acct := public._bank_txn_account(m.user_id, t.plaid_account_id);
  if acct is null then return 'this bank transaction''s account is not set up in your books'; end if;
  amt := abs(t.amount)::bigint;

  case m.kind
    when 'expense' then
      select * into x from public.expenses where id = m.expense_id and user_id = m.user_id;
      if not found then return 'the expense no longer exists'; end if;
      select jl.account_id into e_acct from public.journal_lines jl
       where jl.entry_id = public._active_entry(m.user_id, 'expense', x.id) and jl.credit_cents > 0 limit 1;
      e_amt := x.amount; e_sign := 1;
    when 'payment' then
      select * into py from public.payments where id = m.payment_id and user_id = m.user_id;
      e_acct := py.deposit_account_id; e_amt := py.amount_cents; e_sign := -1; e_void := py.voided_at is not null;
    when 'owner_draw', 'owner_contribution' then
      select * into ow from public.owner_transactions where id = m.owner_transaction_id and user_id = m.user_id;
      if (m.kind = 'owner_draw') <> (ow.kind = 'draw') then return 'this is not that kind of owner transaction'; end if;
      e_acct := ow.account_id; e_amt := ow.amount_cents; e_sign := case ow.kind when 'draw' then 1 else -1 end; e_void := ow.voided_at is not null;
    when 'transfer' then
      select * into tr from public.transfers where id = m.transfer_id and user_id = m.user_id;
      e_amt := tr.amount_cents; e_void := tr.voided_at is not null;
      if m.side = 'from' then e_acct := tr.from_account_id; e_sign := 1; else e_acct := tr.to_account_id; e_sign := -1; end if;
    when 'loan_received' then
      select * into ln from public.loans where id = m.loan_id and user_id = m.user_id;
      e_acct := ln.proceeds_account_id; e_amt := ln.principal_cents; e_sign := -1; e_void := ln.voided_at is not null;
    when 'loan_payment' then
      select * into lp from public.loan_payments where id = m.loan_payment_id and user_id = m.user_id;
      e_acct := lp.paid_from_account_id; e_amt := lp.principal_cents + lp.interest_cents; e_sign := 1; e_void := lp.voided_at is not null;
    when 'refund' then
      select * into rf from public.refunds where id = m.refund_id and user_id = m.user_id;
      e_acct := rf.account_id; e_amt := rf.amount_cents; e_sign := -1; e_void := rf.voided_at is not null;
    when 'interest' then
      select * into bi from public.bank_interest where id = m.interest_id and user_id = m.user_id;
      e_acct := bi.account_id; e_amt := bi.amount_cents; e_sign := -1; e_void := bi.voided_at is not null;
  end case;

  if e_void then return 'voided'; end if;
  if sign(t.amount) <> e_sign then
    return case when e_sign = 1 then 'that item is money going out but the bank shows money coming in' else 'that item is money coming in but the bank shows money going out' end;
  end if;
  if e_acct is distinct from acct then return 'that item is for a different account than the bank transaction'; end if;
  if e_amt is distinct from amt then return 'that item is a different amount than the bank transaction'; end if;
  return null;
end $function$;

create or replace function public._bank_candidates(p_user uuid, t plaid_transactions)
 returns table(kind text, target_id text, side text, label text, event_date date, amount_cents bigint, day_diff integer)
 language plpgsql stable security definer set search_path to 'public','pg_temp' as $function$
#variable_conflict use_column
declare acct uuid := public._bank_txn_account(p_user, t.plaid_account_id); amt bigint := abs(t.amount)::bigint;
begin
  if acct is null then return; end if;
  if t.amount > 0 then
    return query
    select 'expense'::text, x.id, null::text, coalesce(nullif(x.vendor, ''), 'Expense') || coalesce(' - ' || nullif(btrim(x.notes), ''), ''), x.date, x.amount::bigint, abs(x.date - t.date)
      from public.expenses x
     where x.user_id = p_user and x.amount = t.amount and abs(x.date - t.date) <= 14
       and (select jl.account_id from public.journal_lines jl where jl.entry_id = public._active_entry(p_user, 'expense', x.id) and jl.credit_cents > 0 limit 1) = acct
       and not exists (select 1 from public.bank_matches m where m.user_id = p_user and m.undone_at is null and m.expense_id = x.id)
    union all
    select 'owner_draw', o.id::text, null, 'Owner took money out', o.txn_date, o.amount_cents, abs(o.txn_date - t.date)
      from public.owner_transactions o
     where o.user_id = p_user and o.kind = 'draw' and o.voided_at is null and o.account_id = acct and o.amount_cents = amt and abs(o.txn_date - t.date) <= 14
       and not exists (select 1 from public.bank_matches m where m.user_id = p_user and m.undone_at is null and m.owner_transaction_id = o.id)
    union all
    select 'loan_payment', l.id::text, null, 'Loan payment', l.payment_date, l.principal_cents + l.interest_cents, abs(l.payment_date - t.date)
      from public.loan_payments l
     where l.user_id = p_user and l.voided_at is null and l.paid_from_account_id = acct and l.principal_cents + l.interest_cents = amt and abs(l.payment_date - t.date) <= 14
       and not exists (select 1 from public.bank_matches m where m.user_id = p_user and m.undone_at is null and m.loan_payment_id = l.id)
    union all
    select 'transfer', r.id::text, 'from', case r.kind when 'card_payment' then 'Card payment' else 'Transfer' end || ' to ' || (select name from public.accounts where id = r.to_account_id),
           r.transfer_date, r.amount_cents, abs(r.transfer_date - t.date)
      from public.transfers r
     where r.user_id = p_user and r.voided_at is null and r.from_account_id = acct and r.amount_cents = amt and abs(r.transfer_date - t.date) <= 14
       and not exists (select 1 from public.bank_matches m where m.user_id = p_user and m.undone_at is null and m.transfer_id = r.id and m.side = 'from');
  else
    return query
    select 'payment'::text, p.id::text, null::text, 'Payment from ' || coalesce((select c.name from public.customers c where c.id = p.customer_id and c.user_id = p_user), 'a customer'),
           p.payment_date, p.amount_cents, abs(p.payment_date - t.date)
      from public.payments p
     where p.user_id = p_user and p.voided_at is null and p.deposit_account_id = acct and p.amount_cents = amt and abs(p.payment_date - t.date) <= 14
       and not exists (select 1 from public.bank_matches m where m.user_id = p_user and m.undone_at is null and m.payment_id = p.id)
    union all
    select 'owner_contribution', o.id::text, null, 'Owner put money in', o.txn_date, o.amount_cents, abs(o.txn_date - t.date)
      from public.owner_transactions o
     where o.user_id = p_user and o.kind = 'contribution' and o.voided_at is null and o.account_id = acct and o.amount_cents = amt and abs(o.txn_date - t.date) <= 14
       and not exists (select 1 from public.bank_matches m where m.user_id = p_user and m.undone_at is null and m.owner_transaction_id = o.id)
    union all
    select 'loan_received', l.id::text, null, 'Loan received: ' || l.name, l.opened_date, l.principal_cents, abs(l.opened_date - t.date)
      from public.loans l
     where l.user_id = p_user and l.voided_at is null and l.proceeds_account_id = acct and l.principal_cents = amt and abs(l.opened_date - t.date) <= 14
       and not exists (select 1 from public.bank_matches m where m.user_id = p_user and m.undone_at is null and m.loan_id = l.id)
    union all
    select 'transfer', r.id::text, 'to', case r.kind when 'card_payment' then 'Card payment from ' else 'Transfer from ' end || (select name from public.accounts where id = r.from_account_id),
           r.transfer_date, r.amount_cents, abs(r.transfer_date - t.date)
      from public.transfers r
     where r.user_id = p_user and r.voided_at is null and r.to_account_id = acct and r.amount_cents = amt and abs(r.transfer_date - t.date) <= 14
       and not exists (select 1 from public.bank_matches m where m.user_id = p_user and m.undone_at is null and m.transfer_id = r.id and m.side = 'to')
    union all
    select 'refund', f.id::text, null, 'Refund', f.refund_date, f.amount_cents, abs(f.refund_date - t.date)
      from public.refunds f
     where f.user_id = p_user and f.voided_at is null and f.account_id = acct and f.amount_cents = amt and abs(f.refund_date - t.date) <= 14
       and not exists (select 1 from public.bank_matches m where m.user_id = p_user and m.undone_at is null and m.refund_id = f.id);
  end if;
end $function$;

create or replace function public.match_bank_transaction(p_txn text, p_kind text, p_target text, p_side text default null)
 returns uuid language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare u uuid := auth.uid(); t public.plaid_transactions;
begin
  if u is null then raise exception 'not signed in' using errcode = '28000'; end if;
  t := public._bank_txn_for_resolve(u, p_txn);
  if p_kind not in ('expense','payment','owner_draw','owner_contribution','transfer','loan_received','loan_payment','refund') then
    raise exception 'unknown kind' using errcode = '22023';
  end if;
  return public._link_bank(u, t.id, p_kind, p_target, case when p_kind = 'transfer' then p_side end, false);
end $function$;

create or replace function public.undo_bank_resolution(p_txn text)
 returns void language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare u uuid := auth.uid(); m public.bank_matches;
begin
  if u is null then raise exception 'not signed in' using errcode = '28000'; end if;
  select * into m from public.bank_matches where plaid_transaction_id = p_txn and user_id = u and undone_at is null for update;
  if not found then raise exception 'This transaction is not recorded.' using errcode = 'P0002'; end if;
  update public.bank_matches set undone_at = now(), undone_reason = 'You undid it.'
   where user_id = u and undone_at is null and (id = m.id or (m.transfer_id is not null and transfer_id = m.transfer_id));
  if m.created_event then
    case m.kind
      when 'expense' then perform public.delete_expense(m.expense_id);
      when 'payment' then perform public.void_payment(m.payment_id);
      when 'owner_draw' then perform public.void_owner_transaction(m.owner_transaction_id);
      when 'owner_contribution' then perform public.void_owner_transaction(m.owner_transaction_id);
      when 'transfer' then perform public.void_transfer(m.transfer_id);
      when 'loan_received' then perform public.void_loan(m.loan_id);
      when 'loan_payment' then perform public.void_loan_payment(m.loan_payment_id);
      when 'refund' then perform public.void_refund(m.refund_id);
      when 'interest' then perform public._void_interest(u, m.interest_id);
    end case;
  end if;
end $function$;

create or replace function public.resolve_bank_transaction(p_txn text, p_kind text, p_params jsonb default '{}'::jsonb)
 returns uuid language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare
  u uuid := auth.uid(); t public.plaid_transactions; acct uuid; amt bigint; confirm boolean := coalesce((p_params->>'confirm_new')::boolean, false);
  other uuid := nullif(p_params->>'other_account_id', '')::uuid; ty text; eid text; new_id uuid; notes text := nullif(btrim(coalesce(p_params->>'notes', '')), '');
  ints bigint;
begin
  if u is null then raise exception 'not signed in' using errcode = '28000'; end if;
  perform public.seed_chart_of_accounts(u);
  if p_kind = 'unsure' then
    select * into t from public.plaid_transactions where id = p_txn and user_id = u and status = 'active' for update;
    if not found then raise exception 'transaction not found' using errcode = 'P0002'; end if;
    if t.excluded or exists (select 1 from public.bank_matches where plaid_transaction_id = t.id and user_id = u and undone_at is null) then
      raise exception 'This transaction is already handled.' using errcode = '23514';
    end if;
    update public.plaid_transactions set review_state = 'unsure', review_note = notes, updated_at = now() where id = t.id;
    return null;
  end if;

  t := public._bank_txn_for_resolve(u, p_txn);
  acct := public._bank_txn_account(u, t.plaid_account_id); amt := abs(t.amount)::bigint;
  if p_kind not in ('expense','owner_draw','owner_contribution','loan_payment','loan_received','transfer_to','transfer_from','customer_payment','refund','interest') then
    raise exception 'unknown way to record this transaction' using errcode = '22023';
  end if;
  if p_kind in ('expense','owner_draw','loan_payment','transfer_to') and t.amount <= 0 then
    raise exception 'This is money coming in; it cannot be recorded as money going out.' using errcode = '23514';
  end if;
  if p_kind in ('owner_contribution','loan_received','transfer_from','customer_payment','refund','interest') and t.amount >= 0 then
    raise exception 'This is money going out; it cannot be recorded as money coming in.' using errcode = '23514';
  end if;

  if not confirm then
    if exists (select 1 from public._bank_candidates(u, t)) then
      raise exception 'You already recorded something that looks like this. Match it instead, or confirm this is a separate one.' using errcode = 'BC001';
    end if;
    if exists (select 1 from public.bank_transfer_proposals() p where p.out_txn = t.id or p.in_txn = t.id) then
      raise exception 'This looks like a transfer between your own accounts. Confirm the pair instead, or confirm this is a separate one.' using errcode = 'BC001';
    end if;
  end if;

  case p_kind
    when 'expense' then
      eid := gen_random_uuid()::text;
      perform public.save_expense(jsonb_build_object('id', eid, 'date', t.date, 'vendor', coalesce(t.merchant_name, t.name),
        'category', p_params->>'category', 'amount', t.amount, 'notes', coalesce(notes, 'Imported from bank transaction.')), acct);
      return public._link_bank(u, t.id, 'expense', eid, null, true);
    when 'owner_draw' then
      new_id := public._write_owner_txn(u, null, 'draw', t.date, amt, acct, notes);
      return public._link_bank(u, t.id, 'owner_draw', new_id::text, null, true);
    when 'owner_contribution' then
      new_id := public._write_owner_txn(u, null, 'contribution', t.date, amt, acct, notes);
      return public._link_bank(u, t.id, 'owner_contribution', new_id::text, null, true);
    when 'loan_payment' then
      ints := coalesce((p_params->>'interest_cents')::bigint, 0);
      if ints < 0 or ints >= amt then raise exception 'Interest must be less than the payment amount.' using errcode = '23514'; end if;
      new_id := public.record_loan_payment((p_params->>'loan_id')::uuid, t.date, amt - ints, ints, acct, notes);
      return public._link_bank(u, t.id, 'loan_payment', new_id::text, null, true);
    when 'loan_received' then
      new_id := public.record_loan(coalesce(nullif(btrim(p_params->>'name'), ''), 'Loan'), nullif(btrim(coalesce(p_params->>'lender', '')), ''), amt, t.date, acct,
                               nullif(p_params->>'interest_rate_bps', '')::int, notes);
      return public._link_bank(u, t.id, 'loan_received', new_id::text, null, true);
    when 'transfer_to' then
      if other is null then raise exception 'Choose the account the money went to.' using errcode = '23514'; end if;
      select type into ty from public.accounts where id = other and user_id = u;
      new_id := public._write_transfer(u, null, case when ty = 'liability' then 'card_payment' else 'transfer' end, t.date, amt, acct, other, notes);
      return public._link_bank(u, t.id, 'transfer', new_id::text, 'from', true);
    when 'transfer_from' then
      if other is null then raise exception 'Choose the account the money came from.' using errcode = '23514'; end if;
      select type into ty from public.accounts where id = acct;
      new_id := public._write_transfer(u, null, case when ty = 'liability' then 'card_payment' else 'transfer' end, t.date, amt, other, acct, notes);
      return public._link_bank(u, t.id, 'transfer', new_id::text, 'to', true);
    when 'customer_payment' then
      if nullif(p_params->>'customer_id', '') is null then raise exception 'Choose the customer who paid.' using errcode = '23514'; end if;
      new_id := public.record_payment(p_params->>'customer_id', t.date, amt, acct, coalesce(p_params->'applications', '[]'::jsonb),
                                  coalesce(nullif(p_params->>'method', ''), 'other'), nullif(p_params->>'reference', ''), notes);
      return public._link_bank(u, t.id, 'payment', new_id::text, null, true);
    when 'refund' then
      new_id := public._write_refund(u, null, t.date, amt, acct, p_params->>'category', notes);
      return public._link_bank(u, t.id, 'refund', new_id::text, null, true);
    when 'interest' then
      new_id := public._write_interest(u, null, t.date, amt, acct, notes);
      return public._link_bank(u, t.id, 'interest', new_id::text, null, true);
  end case;
  return null;
end $function$;

-- 3. restore the three views (without the customer refund branch/column)
create or replace view public.bank_feed as
 SELECT t.id, t.user_id, t.date, t.name, t.merchant_name, t.amount, t.pending, t.plaid_category, t.plaid_account_id, t.excluded, t.review_state, t.review_note,
    a.id AS account_id, a.name AS account_name, a.type AS account_type,
    m.id AS match_id, m.kind AS match_kind, m.side AS match_side, m.created_event AS match_created_event,
    COALESCE(m.expense_id, (m.payment_id)::text, (m.owner_transaction_id)::text, (m.transfer_id)::text, (m.loan_id)::text, (m.loan_payment_id)::text, (m.refund_id)::text, (m.interest_id)::text) AS match_target,
        CASE
            WHEN (m.id IS NOT NULL) THEN 'recorded'::text
            WHEN t.excluded THEN 'excluded'::text
            WHEN (t.review_state = 'unsure'::text) THEN 'unsure'::text
            WHEN t.pending THEN 'pending'::text
            ELSE 'needs_review'::text
        END AS state,
    ((ob.as_of IS NOT NULL) AND (t.date <= ob.as_of) AND (NOT t.force_review)) AS before_start
   FROM ((((plaid_transactions t
     LEFT JOIN bank_accounts b ON (((b.user_id = t.user_id) AND (b.plaid_account_id = t.plaid_account_id))))
     LEFT JOIN accounts a ON (((a.user_id = t.user_id) AND (a.bank_account_id = b.id))))
     LEFT JOIN opening_balances ob ON ((ob.account_id = a.id)))
     LEFT JOIN bank_matches m ON (((m.user_id = t.user_id) AND (m.plaid_transaction_id = t.id) AND (m.undone_at IS NULL))))
  WHERE (t.status = 'active'::text);
alter view public.bank_feed set (security_invoker = true);

create or replace view public.reconciliation_unlinked_items as
 WITH acct AS (
         SELECT a.id AS account_id, a.user_id, a.type, a.name
           FROM (accounts a JOIN bank_accounts b ON (((b.id = a.bank_account_id) AND (b.user_id = a.user_id))))
          WHERE ((a.system_key IS NULL) AND (b.plaid_account_id IS NOT NULL))
        ), lines AS (
         SELECT ac.account_id, ac.user_id, ac.name AS account_name, e.source_type, e.source_id, e.entry_date, e.reverses_entry_id, e.memo,
                CASE WHEN (ac.type = 'asset'::text) THEN (l.debit_cents - l.credit_cents) ELSE (l.credit_cents - l.debit_cents) END AS effect_cents
           FROM ((acct ac JOIN journal_lines l ON ((l.account_id = ac.account_id))) JOIN journal_entries e ON ((e.id = l.entry_id)))
          WHERE (e.source_type <> 'opening_balance'::text)
        ), linked AS (
         SELECT a2.id AS account_id,
                CASE m.kind WHEN 'loan_received'::text THEN 'loan'::text ELSE m.kind END AS source_type,
            COALESCE(m.expense_id, (m.payment_id)::text, (m.owner_transaction_id)::text, (m.transfer_id)::text, (m.loan_id)::text, (m.loan_payment_id)::text, (m.refund_id)::text, (m.interest_id)::text) AS source_id
           FROM (((bank_matches m
             JOIN plaid_transactions t ON (((t.id = m.plaid_transaction_id) AND (t.user_id = m.user_id))))
             JOIN bank_accounts b ON (((b.user_id = t.user_id) AND (b.plaid_account_id = t.plaid_account_id))))
             JOIN accounts a2 ON (((a2.bank_account_id = b.id) AND (a2.user_id = b.user_id))))
          WHERE (m.undone_at IS NULL)
        ), grouped AS (
         SELECT ln.account_id, ln.user_id, ln.account_name, ln.source_type, ln.source_id,
            max(ln.entry_date) FILTER (WHERE (ln.reverses_entry_id IS NULL)) AS entry_date,
            max(ln.memo) FILTER (WHERE (ln.reverses_entry_id IS NULL)) AS memo,
            (sum(ln.effect_cents))::bigint AS effect_cents
           FROM lines ln
          WHERE (NOT (EXISTS ( SELECT 1 FROM linked k
                  WHERE ((k.account_id = ln.account_id) AND (k.source_type = ln.source_type) AND (k.source_id = ln.source_id)))))
          GROUP BY ln.account_id, ln.user_id, ln.account_name, ln.source_type, ln.source_id
         HAVING (sum(ln.effect_cents) <> (0)::numeric)
        )
 SELECT g.account_id, g.user_id, g.account_name, g.source_type, g.source_id, g.entry_date, g.memo, g.effect_cents,
    ((ob.as_of IS NULL) OR (g.entry_date > ob.as_of)) AS after_start
   FROM (grouped g LEFT JOIN opening_balances ob ON ((ob.account_id = g.account_id)));
alter view public.reconciliation_unlinked_items set (security_invoker = true);

create or replace view public.money_activity as
 SELECT (t.id)::text AS id, t.user_id, t.kind, t.transfer_date AS event_date, t.amount_cents, NULL::text AS label, t.from_account_id AS account_id, t.to_account_id AS other_account_id,
    t.notes, NULL::bigint AS interest_cents, NULL::uuid AS loan_id, NULL::text AS category, t.voided_at, t.created_at,
    (EXISTS ( SELECT 1 FROM bank_matches m WHERE ((m.user_id = t.user_id) AND (m.undone_at IS NULL) AND (m.transfer_id = t.id)))) AS bank_linked
   FROM transfers t
UNION ALL
 SELECT (o.id)::text, o.user_id,
        CASE o.kind WHEN 'draw'::text THEN 'owner_draw'::text ELSE 'owner_contribution'::text END,
    o.txn_date, o.amount_cents, NULL::text, o.account_id, NULL::uuid, o.notes, NULL::bigint, NULL::uuid, NULL::text, o.voided_at, o.created_at,
    (EXISTS ( SELECT 1 FROM bank_matches m WHERE ((m.user_id = o.user_id) AND (m.undone_at IS NULL) AND (m.owner_transaction_id = o.id))))
   FROM owner_transactions o
UNION ALL
 SELECT (l.id)::text, l.user_id, 'loan_received'::text, l.opened_date, l.principal_cents, l.name, l.proceeds_account_id, NULL::uuid, l.notes, NULL::bigint, l.id, NULL::text, l.voided_at, l.created_at,
    (EXISTS ( SELECT 1 FROM bank_matches m WHERE ((m.user_id = l.user_id) AND (m.undone_at IS NULL) AND (m.loan_id = l.id))))
   FROM loans l WHERE (l.origin = 'cash'::text)
UNION ALL
 SELECT (p.id)::text, p.user_id, 'loan_payment'::text, p.payment_date, (p.principal_cents + p.interest_cents),
    ( SELECT ln.name FROM loans ln WHERE (ln.id = p.loan_id)), p.paid_from_account_id, NULL::uuid, p.notes, p.interest_cents, p.loan_id, NULL::text, p.voided_at, p.created_at,
    (EXISTS ( SELECT 1 FROM bank_matches m WHERE ((m.user_id = p.user_id) AND (m.undone_at IS NULL) AND (m.loan_payment_id = p.id))))
   FROM loan_payments p
UNION ALL
 SELECT (r.id)::text, r.user_id, 'refund'::text, r.refund_date, r.amount_cents, NULL::text, r.account_id, NULL::uuid, r.notes, NULL::bigint, NULL::uuid,
    ( SELECT a.name FROM accounts a WHERE (a.id = r.expense_account_id)), r.voided_at, r.created_at,
    (EXISTS ( SELECT 1 FROM bank_matches m WHERE ((m.user_id = r.user_id) AND (m.undone_at IS NULL) AND (m.refund_id = r.id))))
   FROM refunds r
UNION ALL
 SELECT (i.id)::text, i.user_id, 'interest'::text, i.interest_date, i.amount_cents, NULL::text, i.account_id, NULL::uuid, i.notes, NULL::bigint, NULL::uuid,
    ( SELECT a.name FROM accounts a WHERE (a.id = i.income_account_id)), i.voided_at, i.created_at,
    (EXISTS ( SELECT 1 FROM bank_matches m WHERE ((m.user_id = i.user_id) AND (m.undone_at IS NULL) AND (m.interest_id = i.id))))
   FROM bank_interest i
UNION ALL
 SELECT (f.id)::text, f.user_id, 'equipment'::text, f.acquired_date, f.cost_cents, f.name, NULL::uuid, NULL::uuid, NULL::text, NULL::bigint, NULL::uuid, NULL::text, f.voided_at, f.created_at, false
   FROM fixed_assets f
UNION ALL
 SELECT (y.id)::text, y.user_id, 'customer_payment'::text, y.payment_date, y.amount_cents,
    ( SELECT c.name FROM customers c WHERE ((c.id = y.customer_id) AND (c.user_id = y.user_id))), y.deposit_account_id, NULL::uuid, y.notes, NULL::bigint, NULL::uuid, NULL::text, y.voided_at, y.created_at,
    (EXISTS ( SELECT 1 FROM bank_matches m WHERE ((m.user_id = y.user_id) AND (m.undone_at IS NULL) AND (m.payment_id = y.id))))
   FROM payments y;
alter view public.money_activity set (security_invoker = true);

-- 4. bank_matches back to its previous shape
drop index if exists public.bank_matches_customer_refund_live;
alter table public.bank_matches drop constraint if exists bank_matches_kind_target;
alter table public.bank_matches drop constraint if exists bank_matches_one_target;
alter table public.bank_matches drop constraint if exists bank_matches_kind_check;
alter table public.bank_matches drop constraint if exists bank_matches_customer_refund_fkey;
alter table public.bank_matches drop column if exists customer_refund_id;
alter table public.bank_matches add constraint bank_matches_kind_check check (kind = any (array[
  'expense','payment','owner_draw','owner_contribution','transfer','loan_received','loan_payment','refund','interest']));
alter table public.bank_matches add constraint bank_matches_one_target check (
  (expense_id is not null)::int + (payment_id is not null)::int + (owner_transaction_id is not null)::int + (transfer_id is not null)::int
  + (loan_id is not null)::int + (loan_payment_id is not null)::int + (refund_id is not null)::int + (interest_id is not null)::int = 1);
alter table public.bank_matches add constraint bank_matches_kind_target check (
  (kind = 'expense' and expense_id is not null and side is null)
  or (kind = 'payment' and payment_id is not null and side is null)
  or (kind in ('owner_draw','owner_contribution') and owner_transaction_id is not null and side is null)
  or (kind = 'transfer' and transfer_id is not null and side is not null)
  or (kind = 'loan_received' and loan_id is not null and side is null)
  or (kind = 'loan_payment' and loan_payment_id is not null and side is null)
  or (kind = 'refund' and refund_id is not null and side is null)
  or (kind = 'interest' and interest_id is not null and side is null));

-- 5. ledger source type
alter table public.journal_entries drop constraint journal_entries_source_type_check;
alter table public.journal_entries add constraint journal_entries_source_type_check check (source_type = any (array[
  'invoice','payment','expense','bank_transaction','transfer','loan','loan_payment','owner_draw','owner_contribution',
  'equipment','opening_balance','refund','interest','manual']));

-- 6. remove the new tables, functions and (unused) accounts. payment_application_history, _tg_history_append_only() and _tg_history_no_truncate() are KEPT on purpose.
drop table public.customer_refunds;
drop function if exists public.record_customer_refund(uuid, text, date, bigint, uuid, text);
drop function if exists public.void_customer_refund(uuid);
drop function if exists public._write_customer_refund(uuid, uuid, text, date, bigint, uuid, text);
drop function if exists public._void_customer_refund(uuid, uuid);
drop function if exists public._sync_customer_refund_posting(uuid, uuid);
drop function if exists public._check_customer_refund(uuid);
drop function if exists public._check_customer_refund_payment(uuid);
drop function if exists public._check_invoice_refunds_locked(text);
drop function if exists public._check_invoice_refunds(text);
drop function if exists public._payment_refund_restriction(uuid, uuid);
drop function if exists public._customer_refund_debit_account(uuid, text);
drop function if exists public._validate_refund_account(uuid, uuid);
drop function if exists public._require_read_committed();
drop function if exists public._lock_invoice_apps(uuid, text);
drop function if exists public._lock_payment(uuid, uuid);
drop function if exists public._tg_customer_refund_guard();
drop function if exists public.customer_refunds_block_delete_when_posted();
drop function if exists public._tg_customer_refund_check();
drop function if exists public._tg_payment_refund_guard();
drop function if exists public._tg_payment_refund_check();
drop function if exists public._tg_app_refund_guard();
drop function if exists public._tg_app_history();
drop function if exists public._tg_app_refund_check();
-- (public._tg_history_append_only() and public._tg_history_no_truncate() are KEPT with their triggers and keep their restricted privileges;
--  the table's TRUNCATE/REFERENCES/TRIGGER privileges stay revoked from every role except the owner)
drop function if exists public._tg_invoice_refund_guard();
drop function if exists public._tg_invoice_refund_check();

-- 6b. Remove the Phase 1 system accounts (only those with system_key = 'sales_refunds', never by name; a user-created account with the same name has no system key and is never touched).
-- accounts_guard() refuses every deletion of a system account while the user exists. For this one statement it is replaced by a copy that allows exactly:
-- a DELETE of an account whose system_key is 'sales_refunds', while the transaction-local flag bcb.phase1_rollback is 'on', and no journal line references it.
-- Nothing is disabled. The replacement exists only inside this transaction (other sessions keep seeing the committed original), the flag is transaction-local, and the
-- guard is put back from the definition captured in 0b and compared (owner, security attributes, settings, privileges, definition hash) before this script can commit.
-- Any failure here aborts the whole script, including the temporary replacement.
do $rollback_accounts$
declare ids uuid[]; r record; hit boolean; n int; def text := current_setting('bcb.rollback_guard_def', true); sig0 text := current_setting('bcb.rollback_guard_sig', true); sig1 text;
begin
  if def is null or sig0 is null then raise exception 'rollback: the guard snapshot from the pre-flight is missing'; end if;

  perform 1 from public.accounts where system_key = 'sales_refunds' order by id for update;      -- same lock as the pre-flight, taken again for any account created since
  select coalesce(array_agg(id), '{}'::uuid[]) into ids from public.accounts where system_key = 'sales_refunds';
  if exists (select 1 from public.journal_lines l where l.account_id = any(ids)) then
    raise exception 'rollback refused: a sales_refunds system account has journal activity. Fix forward instead.';
  end if;
  for r in
    select c.conrelid::regclass::text as tbl, a.attname::text as col
      from pg_constraint c
      join pg_attribute a on a.attrelid = c.conrelid
       and a.attnum = c.conkey[array_position(c.confkey, (select x.attnum from pg_attribute x where x.attrelid = 'public.accounts'::regclass and x.attname = 'id'))]
     where c.contype = 'f' and c.confrelid = 'public.accounts'::regclass
  loop
    execute format('select exists (select 1 from %s t where t.%I = any($1))', r.tbl, r.col) into hit using ids;
    if hit then
      raise exception 'rollback refused: a Phase 1 sales_refunds system account is referenced by %.% (accounting activity or history exists). Fix forward instead.', r.tbl, r.col;
    end if;
  end loop;
  execute $tmp$
    create or replace function public.accounts_guard()
     returns trigger language plpgsql set search_path to 'public', 'pg_temp' as $g$
    begin
      if tg_op = 'UPDATE' then
        if new.user_id <> old.user_id or new.type <> old.type or new.system_key is distinct from old.system_key then
          raise exception 'account owner, type and system key cannot change' using errcode = '23514';
        end if;
        if old.system_key is not null and new.name <> old.name then
          raise exception 'system account "%" cannot be renamed', old.name using errcode = '23514';
        end if;
        return new;
      end if;
      -- DELETE: allowed only when the whole user is being deleted (parent row already gone) ...
      if old.system_key is not null and exists (select 1 from auth.users u where u.id = old.user_id) then
        -- ... or, during an authorized Phase 1 rollback, for an UNUSED sales_refunds system account (exact key, flag set, no journal line)
        if tg_op = 'DELETE' and old.system_key = 'sales_refunds' and current_setting('bcb.phase1_rollback', true) = 'on'
           and not exists (select 1 from public.journal_lines l where l.account_id = old.id) then
          return old;
        end if;
        raise exception 'system account "%" cannot be deleted', old.name using errcode = '23514';
      end if;
      return old;
    end $g$
  $tmp$;

  perform set_config('bcb.phase1_rollback', 'on', true);
  delete from public.accounts a where a.id = any(ids) and a.system_key = 'sales_refunds';
  get diagnostics n = row_count;
  perform set_config('bcb.phase1_rollback', 'off', true);

  execute def;      -- restore the guard exactly as captured before any change

  select concat_ws('|', p.proowner::regrole::text, p.prosecdef::text, p.provolatile::text, p.proleakproof::text, p.proparallel::text, coalesce(p.proconfig::text, ''), coalesce(p.proacl::text, ''), md5(pg_get_functiondef(p.oid)))
    into sig1 from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = 'accounts_guard' and pg_get_function_identity_arguments(p.oid) = '';
  if sig1 is distinct from sig0 then raise exception 'rollback aborted: accounts_guard() was not restored exactly (before: %; after: %)', sig0, sig1; end if;
  if n <> cardinality(ids) then raise exception 'rollback aborted: expected to remove % sales_refunds account(s), removed %', cardinality(ids), n; end if;
  if exists (select 1 from public.accounts where system_key = 'sales_refunds') then
    raise exception 'rollback aborted: a sales_refunds system account remains (created after the locks were taken); nothing was committed';
  end if;
end $rollback_accounts$;

-- 0c. Quiet-system check, LAST STATEMENT (just before the commit). A session that is already inside the Phase 1 seeding function, or about to call it, keeps running the Phase 1
-- function body it already started: if it was merely waiting (for the lock above or for anything else) it would resume AFTER this commit and create a sales_refunds account
-- that no rollback removes. Locks cannot prevent that, so this script REFUSES (and rolls back completely) if any other client session is in a transaction or running a statement,
-- or if other sessions cannot be seen (the running role needs pg_read_all_stats). Quiesce application traffic first, then retry. A session that starts in the few
-- microseconds between this check and the commit is not covered; see docs/CUSTOMER_REFUNDS_ROLLBACK_TEST_PLAN.md section 13 for the remaining risk and the proposed forward-migration guard.
-- (pg_stat_activity is read here for the first time in this transaction, so it shows the current state.)
do $rollback_quiet_check$
declare busy text;
begin
  select string_agg(format('pid %s (%s / %s / %s)', a.pid, coalesce(a.usename::text, '?'), coalesce(nullif(a.application_name, ''), '-'), coalesce(a.state, 'not visible')), '; ' order by a.pid) into busy
    from pg_stat_activity a
   where a.datname = current_database() and a.backend_type = 'client backend' and a.pid <> pg_backend_pid() and a.state is distinct from 'idle';
  if busy is not null then
    raise exception 'rollback refused, nothing was changed: other sessions are in a transaction or running a statement (%). Quiesce application traffic and retry.', busy;
  end if;
end $rollback_quiet_check$;
