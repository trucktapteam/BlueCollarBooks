-- Interest income (bank interest earned) posting path.
-- Posts Dr <bank/savings asset account> / Cr Interest Income. Creates NO invoice, payment, or owner row.
-- Mirrors the refunds pattern (table + deferred checks + bank_matches kind).
-- Prior definitions of every replaced function/view were captured before this migration (see git history of db/).

-- 1. Chart of accounts: Interest Income system account + reserved name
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

-- 2. bank_interest table
create table public.bank_interest (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  interest_date date not null check (interest_date between date '2000-01-01' and date '2100-12-31'),
  amount_cents bigint not null check (amount_cents > 0),
  account_id uuid not null,
  income_account_id uuid not null,
  notes text,
  voided_at timestamptz,
  created_at timestamptz not null default now(),
  constraint bank_interest_id_user_unique unique (id, user_id),
  constraint bank_interest_account_fkey foreign key (account_id, user_id) references public.accounts (id, user_id),
  constraint bank_interest_income_account_fkey foreign key (income_account_id, user_id) references public.accounts (id, user_id)
);
alter table public.bank_interest enable row level security;
create policy bank_interest_select_own on public.bank_interest for select using (auth.uid() = user_id);
revoke all on public.bank_interest from public, anon, authenticated;
grant select on public.bank_interest to authenticated;
create index bank_interest_user_idx on public.bank_interest (user_id);

-- 3. journal_entries source_type
alter table public.journal_entries drop constraint journal_entries_source_type_check;
alter table public.journal_entries add constraint journal_entries_source_type_check check (source_type = any (array[
  'invoice','payment','expense','bank_transaction','transfer','loan','loan_payment','owner_draw','owner_contribution',
  'equipment','opening_balance','refund','interest','manual']));

-- 4. posting functions (internal only)
create or replace function public._sync_interest_posting(p_user uuid, p_id uuid)
 returns uuid language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare r public.bank_interest; an text;
begin
  select * into r from public.bank_interest where id = p_id and user_id = p_user;
  if not found then raise exception 'interest not found' using errcode = 'P0002'; end if;
  select name into an from public.accounts where id = r.account_id;
  return public._sync_event(p_user, 'interest', r.id::text, r.voided_at is null, r.interest_date, 'Bank interest earned (' || an || ')',
    jsonb_build_object(r.account_id::text, r.amount_cents), jsonb_build_object(r.income_account_id::text, r.amount_cents));
end $function$;

create or replace function public._check_interest(p_id uuid)
 returns void language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare r public.bank_interest;
begin
  select * into r from public.bank_interest where id = p_id;
  if not found then return; end if;
  perform public._check_event(r.user_id, 'interest', r.id::text, r.voided_at is null, r.interest_date,
    jsonb_build_object(r.account_id::text, r.amount_cents), jsonb_build_object(r.income_account_id::text, r.amount_cents));
end $function$;

create or replace function public._tg_interest_check()
 returns trigger language plpgsql security definer set search_path to 'public','pg_temp' as $function$
begin perform public._check_interest(new.id); return null; end $function$;

create or replace function public.bank_interest_block_delete_when_posted()
 returns trigger language plpgsql security definer set search_path to 'public','pg_temp' as $function$
begin
  if exists (select 1 from auth.users u where u.id = old.user_id) and public._active_entry(old.user_id, 'interest', old.id::text) is not null then
    raise exception 'interest is posted to the books; void it instead of deleting' using errcode = '23503';
  end if;
  return old;
end $function$;

create or replace function public._write_interest(p_user uuid, p_id uuid, p_date date, p_amount bigint, p_account uuid, p_notes text)
 returns uuid language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare rid uuid := p_id; a public.accounts; ia uuid;
begin
  if p_amount is null or p_amount <= 0 then raise exception 'amount must be greater than zero' using errcode = '23514'; end if;
  if p_date is null then raise exception 'a date is required' using errcode = '23514'; end if;
  select * into a from public.accounts where id = p_account and user_id = p_user;
  if not found or not a.is_active or a.system_key is not null or a.bank_account_id is null or a.type <> 'asset' then
    raise exception 'bank interest can only be recorded into a bank or savings account' using errcode = '23514';
  end if;
  select id into ia from public.accounts where user_id = p_user and system_key = 'interest_income' and type = 'income';
  if ia is null then raise exception 'the Interest Income account is missing' using errcode = 'P0002'; end if;
  if rid is null then
    insert into public.bank_interest (user_id, interest_date, amount_cents, account_id, income_account_id, notes)
    values (p_user, p_date, p_amount, p_account, ia, p_notes) returning id into rid;
  else
    update public.bank_interest set interest_date = p_date, amount_cents = p_amount, account_id = p_account, income_account_id = ia, notes = p_notes where id = rid and user_id = p_user;
  end if;
  perform public._sync_interest_posting(p_user, rid);
  return rid;
end $function$;

create or replace function public._void_interest(p_user uuid, p_id uuid)
 returns void language plpgsql security definer set search_path to 'public','pg_temp' as $function$
declare r public.bank_interest;
begin
  select * into r from public.bank_interest where id = p_id and user_id = p_user for update;
  if not found then raise exception 'interest not found' using errcode = 'P0002'; end if;
  if r.voided_at is not null then return; end if;
  update public.bank_interest set voided_at = now() where id = r.id;
  perform public._sync_interest_posting(p_user, r.id);
end $function$;

create trigger audit_row after insert or delete or update on public.bank_interest for each row execute function public._tg_audit_row();
create trigger bank_interest_block_delete_when_posted before delete on public.bank_interest for each row execute function public.bank_interest_block_delete_when_posted();
create constraint trigger bank_interest_check after insert or update on public.bank_interest deferrable initially deferred for each row execute function public._tg_interest_check();
create constraint trigger bank_interest_match_check after update on public.bank_interest deferrable initially deferred for each row execute function public._tg_revalidate_matches('interest_id');

revoke all on function public._sync_interest_posting(uuid,uuid), public._check_interest(uuid), public._tg_interest_check(),
  public.bank_interest_block_delete_when_posted(), public._write_interest(uuid,uuid,date,bigint,uuid,text), public._void_interest(uuid,uuid)
  from public, anon, authenticated;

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

-- 5. bank_matches: new kind + target column
alter table public.bank_matches add column interest_id uuid;
alter table public.bank_matches add constraint bank_matches_interest_fkey foreign key (interest_id, user_id) references public.bank_interest (id, user_id);
create unique index bank_matches_interest_live on public.bank_matches (interest_id) where undone_at is null and interest_id is not null;

alter table public.bank_matches drop constraint bank_matches_kind_check;
alter table public.bank_matches add constraint bank_matches_kind_check check (kind = any (array[
  'expense','payment','owner_draw','owner_contribution','transfer','loan_received','loan_payment','refund','interest']));

alter table public.bank_matches drop constraint bank_matches_one_target;
alter table public.bank_matches add constraint bank_matches_one_target check (
  (expense_id is not null)::int + (payment_id is not null)::int + (owner_transaction_id is not null)::int + (transfer_id is not null)::int
  + (loan_id is not null)::int + (loan_payment_id is not null)::int + (refund_id is not null)::int + (interest_id is not null)::int = 1);

alter table public.bank_matches drop constraint bank_matches_kind_target;
alter table public.bank_matches add constraint bank_matches_kind_target check (
  (kind = 'expense' and expense_id is not null and side is null)
  or (kind = 'payment' and payment_id is not null and side is null)
  or (kind in ('owner_draw','owner_contribution') and owner_transaction_id is not null and side is null)
  or (kind = 'transfer' and transfer_id is not null and side is not null)
  or (kind = 'loan_received' and loan_id is not null and side is null)
  or (kind = 'loan_payment' and loan_payment_id is not null and side is null)
  or (kind = 'refund' and refund_id is not null and side is null)
  or (kind = 'interest' and interest_id is not null and side is null));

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

-- 6. views (re-assert security_invoker after replace)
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

-- 7. dashboard + P&L. Customer payments (payment_applications) and other income (ledger, non-'income' system accounts)
-- are computed separately and then summed, so nothing is counted twice. Unpaid invoices never count as cash income.
create or replace function public.dashboard_summary(p_today date, p_month_start date, p_month_end date)
 returns table(cash_available_cents bigint, money_in_cents bigint, money_out_cents bigint, profit_cents bigint, waiting_to_be_paid_cents bigint, overdue_cents bigint, accounts_without_starting_balance integer, has_bank_accounts boolean)
 language plpgsql stable set search_path to 'public','pg_temp' as $function$
declare u uuid := auth.uid(); cash bigint; mi bigint; other_in bigint; mo bigint; wait bigint; od bigint; missing int; banks int;
begin
  if u is null then raise exception 'not signed in' using errcode = '28000'; end if;
  select coalesce(sum(l.debit_cents - l.credit_cents), 0) into cash
    from public.accounts a join public.journal_lines l on l.account_id = a.id join public.journal_entries e on e.id = l.entry_id
   where a.user_id = u and a.type = 'asset' and a.system_key is null and a.bank_account_id is not null and e.entry_date <= p_today;
  select coalesce(sum(pa.amount_cents), 0) into mi
    from public.payment_applications pa join public.payments p on p.id = pa.payment_id
   where p.user_id = u and p.voided_at is null and p.payment_date between p_month_start and p_month_end;
  -- other income (e.g. bank interest): cash income recorded straight to an income account, never invoice revenue
  select coalesce(sum(l.credit_cents - l.debit_cents), 0) into other_in
    from public.accounts a join public.journal_lines l on l.account_id = a.id join public.journal_entries e on e.id = l.entry_id
   where a.user_id = u and a.type = 'income' and a.system_key is distinct from 'income' and e.entry_date between p_month_start and p_month_end;
  mi := mi + other_in;
  select coalesce(sum(l.debit_cents - l.credit_cents), 0) into mo
    from public.accounts a join public.journal_lines l on l.account_id = a.id join public.journal_entries e on e.id = l.entry_id
   where a.user_id = u and a.type = 'expense' and e.entry_date between p_month_start and p_month_end;
  select coalesce(sum(b.balance_cents), 0), coalesce(sum(b.balance_cents) filter (where b.derived_status = 'Overdue'), 0) into wait, od
    from public.invoice_balances_as_of(p_today) b where b.user_id = u;
  select count(*) filter (where not exists (select 1 from public.journal_entry_trace t where t.source_type = 'opening_balance'
                                            and t.source_id = a.id::text and t.status = 'active')), count(*)
    into missing, banks
    from public.accounts a where a.user_id = u and a.system_key is null and a.bank_account_id is not null and a.is_active;
  return query select cash, mi, mo, mi - mo, wait, od, missing, banks > 0;
end $function$;

create or replace function public.report_profit_and_loss(p_from date, p_to date, p_basis text default 'cash')
 returns table(section text, account_id uuid, name text, amount_cents bigint)
 language plpgsql stable set search_path to 'public','pg_temp' as $function$
declare u uuid := auth.uid();
begin
  if u is null then raise exception 'not signed in' using errcode = '28000'; end if;
  if p_basis not in ('cash', 'accrual') then raise exception 'basis must be cash or accrual' using errcode = '22023'; end if;
  return query
    select 'expense'::text, a.id, a.name, sum(l.debit_cents - l.credit_cents)::bigint
      from public.accounts a join public.journal_lines l on l.account_id = a.id join public.journal_entries e on e.id = l.entry_id
     where a.user_id = u and a.type = 'expense' and e.entry_date between p_from and p_to
     group by a.id, a.name having sum(l.debit_cents - l.credit_cents) <> 0
    union all
    -- accrual: every income account from the ledger (invoice revenue + interest)
    select 'income'::text, a.id, a.name, sum(l.credit_cents - l.debit_cents)::bigint
      from public.accounts a join public.journal_lines l on l.account_id = a.id join public.journal_entries e on e.id = l.entry_id
     where p_basis = 'accrual' and a.user_id = u and a.type = 'income' and e.entry_date between p_from and p_to
     group by a.id, a.name having sum(l.credit_cents - l.debit_cents) <> 0
    union all
    -- cash: customer payments actually received (not invoices)
    select 'income'::text, a.id, a.name, sum(pa.amount_cents)::bigint
      from public.payment_applications pa join public.payments p on p.id = pa.payment_id
      join public.accounts a on a.user_id = p.user_id and a.system_key = 'income'
     where p_basis = 'cash' and p.user_id = u and p.voided_at is null and p.payment_date between p_from and p_to
     group by a.id, a.name
    union all
    -- cash: other income that is itself cash (bank interest), as its own line; invoice revenue ('income') stays excluded
    select 'income'::text, a.id, a.name, sum(l.credit_cents - l.debit_cents)::bigint
      from public.accounts a join public.journal_lines l on l.account_id = a.id join public.journal_entries e on e.id = l.entry_id
     where p_basis = 'cash' and a.user_id = u and a.type = 'income' and a.system_key is distinct from 'income' and e.entry_date between p_from and p_to
     group by a.id, a.name having sum(l.credit_cents - l.debit_cents) <> 0
    union all
    select 'unapplied'::text, null::uuid, 'Payments received but not yet matched to an invoice'::text, sum(pb.unapplied_cents)::bigint
      from public.payment_balances pb
     where p_basis = 'cash' and pb.user_id = u and pb.payment_date between p_from and p_to and pb.unapplied_cents > 0
     having sum(pb.unapplied_cents) > 0;
end $function$;
